import assert from "node:assert/strict";
import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { PreparedSnapshot } from "../src/checkout";
import { beginJob, control, finishJob, integrationTarget, targetSnapshot } from "../src/jobs";

const session = "coordinator";
const signal = () => AbortSignal.timeout(15_000);
const text = (root: string, file: string) => readFileSync(join(root, file), "utf8");

function git(cwd: string, ...args: string[]) {
	return execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
		"-c", "user.email=fixture@example.invalid", ...args], {
		cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trimEnd();
}

async function fixture(run: (root: string, target: string, base: string) => Promise<void>) {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "omp-target-"));
	const root = join(dir, "repo");
	const old = process.env.OMP_OMNIGENT_STATE_DIR;
	process.env.OMP_OMNIGENT_STATE_DIR = join(dir, "state");
	let target: string | undefined;
	try {
		mkdirSync(join(root, "lib"), { recursive: true });
		writeFileSync(join(root, "lib/input"), "base\n");
		writeFileSync(join(root, "obsolete"), "tracked\n");
		writeFileSync(join(root, ".gitignore"), "ignored\n");
		git(root, "init", "-q", "-b", "main");
		git(root, "add", ".");
		git(root, "commit", "-qm", "fixture");
		const base = git(root, "rev-parse", "HEAD");
		const created = await integrationTarget(root, session, { action: "create" });
		assert.ok(created.active && created.path);
		assert.equal(created.baseSha, base);
		assert.equal(realpathSync(created.path), created.path);
		assert.ok(relative(root, created.path).startsWith("../"));
		target = created.path;
		await run(root, target, base);
	} finally {
		if (old === undefined) delete process.env.OMP_OMNIGENT_STATE_DIR;
		else process.env.OMP_OMNIGENT_STATE_DIR = old;
		if (target && existsSync(target)) git(root, "worktree", "remove", "--force", target);
		rmSync(dir, { recursive: true, force: true });
	}
}

async function freeze(root: string) {
	const snapshot = await targetSnapshot(root, session);
	assert.ok(snapshot);
	return snapshot;
}

function writer(root: string, snapshot: PreparedSnapshot, agent = "Writer") {
	return beginJob(root, agent, "antigravity-native", { snapshot, agent });
}

test("a detached integration worktree belongs to one session and survives repeat create and clear", () => fixture(async (root, target, base) => {
	assert.equal(resolve(target, git(target, "rev-parse", "--git-common-dir")), join(root, ".git"));
	assert.equal(git(target, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
	assert.equal(git(target, "rev-parse", "HEAD"), base);
	writeFileSync(join(target, "draft"), "keep me");
	assert.equal((await integrationTarget(root, "other", { action: "status" })).active, false);
	assert.equal(await targetSnapshot(root, "other"), undefined);
	await integrationTarget(root, "other", { action: "clear" });
	assert.equal((await integrationTarget(root, session, { action: "status" })).path, target);
	assert.equal((await integrationTarget(root, session, { action: "create", baseSha: base })).path, target);
	assert.equal((await integrationTarget(root, session, { action: "clear" })).active, false);
	assert.equal((await integrationTarget(root, session, { action: "status" })).active, false);
	assert.equal(await targetSnapshot(root, session), undefined);
	assert.equal(text(target, "draft"), "keep me");
}));

test("parallel workers share a frozen candidate and the next dispatch sees both uncommitted deltas", () => fixture(async (root, target, base) => {
	writeFileSync(join(root, "lib/input"), "parent\n");
	git(root, "add", "lib/input");
	writeFileSync(join(root, "private"), "parent only");
	const status = git(root, "status", "--porcelain");
	const binary = Buffer.from([0, 255, 128, 1]);
	writeFileSync(join(target, "lib/input"), "candidate\n");
	writeFileSync(join(target, "blob"), binary);
	writeFileSync(join(target, "ignored"), "local only");
	rmSync(join(target, "obsolete"));
	const frozen = await freeze(root);
	const one = await writer(root, frozen, "First");
	writeFileSync(join(target, "later"), "after freeze");
	const two = await writer(root, frozen, "Second");
	assert.notEqual(one.path, two.path);
	for (const { path } of [one, two]) {
		assert.equal(text(path, "lib/input"), "candidate\n");
		assert.deepEqual(readFileSync(join(path, "blob")), binary);
		for (const file of ["private", "ignored", "obsolete", "later"]) assert.ok(!existsSync(join(path, file)), file);
	}
	writeFileSync(join(one.path, "lib/input"), "first\n");
	writeFileSync(join(two.path, "second"), "second\n");
	const results = await Promise.all([finishJob(one.job, signal()), finishJob(two.job, signal())]);
	for (const result of results) assert.match(result!, /Applied to integration target/i);
	const next = await writer(root, await freeze(root), "Next");
	for (const dir of [target, next.path]) {
		assert.equal(text(dir, "lib/input"), "first\n");
		assert.equal(text(dir, "second"), "second\n");
		assert.equal(text(dir, "later"), "after freeze");
		assert.deepEqual(readFileSync(join(dir, "blob")), binary);
		assert.ok(!existsSync(join(dir, "obsolete")));
	}
	assert.equal(text(target, "ignored"), "local only");
	assert.equal(git(target, "rev-parse", "HEAD"), base);
	assert.equal(git(root, "rev-parse", "HEAD"), base);
	assert.equal(git(root, "status", "--porcelain"), status);
	assert.equal(text(root, "lib/input"), "parent\n");
	assert.equal(text(root, "private"), "parent only");
}), 15000);

test("a same-line conflict keeps the entire patch for review and cannot be merged into the matching primary", () => fixture(async (root, target, base) => {
	const { job, path } = await writer(root, await freeze(root));
	writeFileSync(join(path, "also"), "independent\n");
	writeFileSync(join(path, "lib/input"), "worker\n");
	writeFileSync(join(target, "lib/input"), "concurrent\n");
	assert.match((await finishJob(job, signal()))!, /conflict/i);
	assert.equal(job.stage, "blocked");
	await assert.rejects(finishJob(job, signal()), /already handled/);
	const patch = await control(root, `diff ${job.id}`, signal());
	assert.match(patch, /\+worker/);
	assert.match(patch, /\+independent/);
	await control(root, "verify true", signal());
	await assert.rejects(control(root, `merge ${job.id}`, signal()));
	assert.equal(text(target, "lib/input"), "concurrent\n");
	assert.ok(!existsSync(join(target, "also")));
	assert.equal(git(root, "rev-parse", "HEAD"), base);
	assert.equal(git(root, "status", "--porcelain"), "");

	const resolution = await targetSnapshot(root, session, [job.id]);
	assert.ok(resolution);
	const fix = await writer(root, resolution, "Resolver");
	assert.equal(text(fix.path, "lib/input"), "concurrent\n");
	assert.match(text(fix.path, `.omni-conflicts/${job.id}.patch`), /\+worker/);
	writeFileSync(join(fix.path, "lib/input"), "concurrent + worker\n");
	writeFileSync(join(fix.path, "also"), "independent\n");
	await finishJob(fix.job, signal());
	assert.equal(text(target, "lib/input"), "concurrent + worker\n");
	assert.equal(text(target, "also"), "independent\n");
	assert.ok(!existsSync(join(target, ".omni-conflicts")));
	await assert.rejects(targetSnapshot(root, session, [job.id]), /unresolved conflict/);
}), 15000);

test("a clean linked checkout has one coordinator, cannot be stolen or substituted, and never targets a branch", () => fixture(async (root, target) => {
	await assert.rejects(integrationTarget(root, "other", { action: "set", path: target }), /another OMP session/);
	await assert.rejects(integrationTarget(root, "other", { action: "set", path: root }));
	await integrationTarget(root, session, { action: "clear" });
	git(target, "switch", "-qc", "local");
	await assert.rejects(integrationTarget(root, session, { action: "set", path: target }), /detached/);
	git(target, "switch", "-q", "--detach");
	writeFileSync(join(target, "private"), "not an input");
	await assert.rejects(integrationTarget(root, session, { action: "set", path: target }), /clean/);
	rmSync(join(target, "private"));
	await integrationTarget(root, session, { action: "set", path: target });
	const frozen = await freeze(root);
	git(root, "worktree", "remove", target);
	git(root, "worktree", "add", "-q", "--detach", target, "HEAD");
	await assert.rejects(freeze(root));
	await assert.rejects(writer(root, frozen));
}));

test("integration preserves unrelated lines and staging, and refuses a late duplicate return", () => fixture(async (root, target) => {
	const lines = Array.from({length: 20}, (_, i) => `test line ${i}\n`).join("");
	writeFileSync(join(target, "lib/input"), lines);
	git(target, "add", "lib/input");
	const { job, path } = await writer(root, await freeze(root));
	await assert.rejects(integrationTarget(root, session, { action: "clear" }), /running/);
	const duplicate = structuredClone(job);
	writeFileSync(join(target, "lib/input"), lines.replace("line 0", "local"));
	writeFileSync(join(path, "lib/input"), lines.replace("line 19", "worker"));
	await finishJob(job, signal());
	assert.equal(text(target, "lib/input"), lines.replace("line 0", "local").replace("line 19", "worker"));
	assert.equal(git(target, "show", ":lib/input"), lines.trimEnd());
	writeFileSync(join(target, "lib/input"), lines);
	await assert.rejects(finishJob(duplicate, signal()), /already handled/);
	assert.equal(text(target, "lib/input"), lines);
}), 15000);

for (const change of ["removed", "retargeted"]) {
	test(`a ${change} integration worktree cannot receive a pending delta or redirect it to the primary`, () => fixture(async (root, target, base) => {
		const { job, path } = await writer(root, await freeze(root));
		writeFileSync(join(path, "result"), "pending\n");
		if (change === "removed") git(root, "worktree", "remove", target);
		else git(target, "commit", "--allow-empty", "-qm", "different tip");
		const [result] = await Promise.allSettled([finishJob(job, signal())]);
		if (result.status === "fulfilled") assert.equal(job.stage, "blocked");
		assert.equal(existsSync(target), change !== "removed");
		assert.ok(!existsSync(join(target, "result")));
		assert.equal(git(root, "rev-parse", "HEAD"), base);
		assert.equal(git(root, "status", "--porcelain"), "");
	}));
}

for (const restriction of ["scope lib", "policy never"]) {
	test(`integration respects ${restriction} imposed while a worker is active`, () => fixture(async (root, target) => {
		const { job, path } = await writer(root, await freeze(root));
		writeFileSync(join(path, "outside"), "pending\n");
		await control(root, restriction, signal());
		const [result] = await Promise.allSettled([finishJob(job, signal())]);
		if (result.status === "fulfilled") assert.doesNotMatch(result.value ?? "", /Applied to integration target/i);
		assert.match(text(job.dir, "changes.patch"), /\+pending/);
		for (const dir of [target, root]) assert.ok(!existsSync(join(dir, "outside")));
	}));
}
