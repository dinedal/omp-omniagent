import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { baseImage, stopContainer, verifyInContainer, workerVMs } from "../src/container";
import { project, read, stateRoot } from "../src/store";
import type { Job } from "../src/jobs";
import { dir, fixture, receipt, root, run, trace } from "./omp";

const count = process.argv[2] === "fleet" ? 11 : 2;
const token = () => randomUUID().slice(0, 8);
const initial = token(), a = token(), b = token();
const { cwd, git } = fixture({ "base.txt": `${initial}\n` });
const state = realpathSync(stateRoot());
assert.equal(state, join(cwd, "..", "bindings"));
const jobs = project(cwd);
const scratch = join(git("rev-parse", "--absolute-git-dir"), "omp-omniagent/smoke");
const candidate = join(cwd, "..", "candidate");
const base = git("rev-parse", "HEAD");
const file = (path: string) => readFileSync(path, "utf8");
const inCandidate = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", candidate, ...args], {
	env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_INDEX_FILE: join(scratch, "index") },
});
function stage(name: string, value: string) {
	writeFileSync(join(candidate, "lib/dependency.txt"), `${value}\n`);
	inCandidate("read-tree", base);
	inCandidate("add", "-A", "--", "lib", "requirements.txt", ...(value === b ? ["authored.txt"] : []));
	writeFileSync(join(scratch, `${name}.patch`), inCandidate("diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"));
	return inCandidate("write-tree").toString().trim();
}
console.log(`Live snapshot: ${count} Haiku workers, retained correction, fresh resolver · ${dir}`);
try {
	mkdirSync(scratch, { recursive: true, mode: 0o700 });
	git("worktree", "add", "-q", "-b", "candidate", candidate, base);
	mkdirSync(join(candidate, "lib"));
	writeFileSync(join(candidate, "requirements.txt"), "humanize==4.12.1\n");
	const first = stage("one", a);
	writeFileSync(join(candidate, "authored.txt"), `${a}\n`);
	const next = stage("two", b);
	writeFileSync(join(cwd, "base.txt"), "wrong tip\n");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "move parent");
	writeFileSync(join(cwd, "dirty"), "host only\n");
	const before = git("status", "--porcelain");
	const { messages, text } = await run(randomUUID(), "coord/snapshot", `Pin ${base} ${first} ${next} ${count}`, [
		"-e", join(root, "live/coordinator.ts"), "--tools", "omni_snapshot,omni_image,omni_refresh,task,write,wait,omni_transcript",
		"--models", "coord/snapshot,omnigent/haiku:low",
	], cwd);
	assert.match(text, /Finished snapshot checks/);
	const results = messages.filter(m => m.role === "toolResult");
	const output = (name: string) => results.filter(r => r.toolName === name).map(r => r.content.map(c => c.type === "text" ? c.text : "").join("\n"));
	const [original, correction, resolver] = output("omni_transcript");
	assert.ok(original.includes(`treeSha=${first}`) && original.includes(`baseSha=${base}`), original);
	assert.ok(correction.includes(`treeSha=${next}`) && correction.includes(`baseSha=${base}`), correction);
	assert.ok(resolver.includes(`treeSha=${next}`) && resolver.includes("No worker changes."), resolver);
	const answer = output("wait").join("\n");
	assert.ok(answer.includes(initial) && answer.includes(a) && answer.includes(b), answer);
	const refreshed = JSON.parse(output("omni_refresh")[0]);
	assert.equal(refreshed.treeSha, next);
	assert.equal(refreshed.agent, "Author");
	const records = trace();
	const checkouts = records.filter(r => r.event === "worktree");
	assert.equal(checkouts.length, count + 2, "failed preflights must not dispatch workers");
	assert.equal(new Set(checkouts.map(r => r.session)).size, count + 1);
	let author: Job | undefined;
	for (const session of new Set(checkouts.map(r => r.session))) {
		const { job, model } = receipt(session, cwd);
		assert.match(model, /^claude-haiku-/);
		const j = read<Job>(join(jobs, job, "job.json"))!;
		assert.equal(j.repo.base, base);
		assert.equal(j.repo.snapshot?.treeSha, j.agent === "BaseOnly" ? git("rev-parse", `${base}^{tree}`) :
			j.agent === "Author" || j.agent === "Resolver" ? next : first, j.agent);
		assert.equal(j.image?.name === baseImage, j.agent === "BaseOnly");
		assert.ok(!existsSync(join(j.dir, "work/dirty")) && !existsSync(join(j.dir, "work/.git/omp-omniagent")));
		assert.equal(file(join(j.dir, "work/base.txt")).trim(), initial);
		const links = records.filter(r => r.session === session && r.event === "session").map(r => new URL(r.detail).pathname);
		assert.equal(new Set(links).size, 1, "native session changed");
		if (j.agent === "Author") {
			author = j;
			assert.equal(j.id, refreshed.work);
			assert.equal(links.length, 2);
			assert.deepEqual(j.files, ["corrected.txt"]);
		} else {
			assert.equal(links.length, 1);
			assert.deepEqual(j.files, []);
		}
	}
	assert.ok(author?.image);
	const patch = join(author.dir, "changes.patch");
	assert.ok(correction.includes(`workerPatch=${patch}`));
	const old = read<Job>(join(refreshed.archive, "job.json"))!;
	assert.equal(old.id, author.id);
	assert.equal(old.repo.snapshot?.treeSha, first);
	assert.deepEqual(old.files, ["authored.txt"]);
	assert.ok(file(join(refreshed.archive, "changes.patch")).includes(`+${a}`));
	assert.ok(file(patch).includes(`+${b}`));
	assert.doesNotMatch(file(patch), /dependency|requirements|authored/);
	inCandidate("apply", "--check", patch);
	inCandidate("apply", patch);
	assert.equal(file(join(candidate, "corrected.txt")).trim(), b);
	assert.equal(git("status", "--porcelain"), before);
	assert.equal(file(join(cwd, "base.txt")), "wrong tip\n");
	assert.equal(existsSync(join(jobs, "image.json")), false);
	console.log(`PASS invalid inputs rejected, ${count} parallel pins, both role forms, same-session refresh, fresh resolver and manual worker-only apply`);
	const clean = join(cwd, "..", "verify");
	mkdirSync(clean);
	await verifyInContainer(clean, `python -c 'import humanize; assert humanize.intcomma(12345)=="12,345"'`, AbortSignal.timeout(45_000), author.image);
	console.log("PASS Linux snapshot-installed Python dependency, unchanged host and normal image selection");
} finally {
	for (const vm of (await workerVMs(state)).values()) if (vm.owned) await stopContainer(vm.id, true, vm);
	for (const path of readdirSync(jobs).filter(p => /^image-[0-9a-f]{64}\.json$/.test(p))) {
		const name = read<{ name: string }>(join(jobs, path))?.name;
		if (name && /^omp-omnigent-project:[a-f0-9-]+$/.test(name)) execFileSync("/usr/local/bin/container", ["image", "delete", name]);
	}
	rmSync(dir, { recursive: true, force: true });
}
