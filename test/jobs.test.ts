import assert from "node:assert/strict";
import { spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { beginJob, control, finishJob, interruptJob, refreshJob, snapshotReport } from "../src/jobs";
import { prepareSnapshot, repository } from "../src/checkout";
import { inspectRetained, resumeWorker } from "../src/recovery";
import { Worker } from "../src/worker";
import * as container from "../src/container";
import { Transcripts } from "../src/transcript";
import { collect } from "../src/gc";
import { lockFile, LockBusy, project, savePrivate, stateRoot, Store } from "../src/store";
import { baseImage, checkpointName } from "../src/container";
import { manageImage } from "../src/images";
import { skillReader } from "../src/skills";
import { symlinkSync } from "node:fs";

const agy = "antigravity-native";
const signal = () => AbortSignal.timeout(15_000);
async function fixture(run: (root: string, action: (command: string) => Promise<string>) => Promise<void>) {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "omp-jobs-"));
	const root = join(dir, "repo");
	const old = process.env.OMP_OMNIGENT_STATE_DIR;
	process.env.OMP_OMNIGENT_STATE_DIR = join(dir, "state");
	try {
		mkdirSync(join(root, "lib"), { recursive: true });
		writeFileSync(join(root, "lib/input"), "base\n");
		const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root,
			env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
		git("init", "-q", "-b", "main");
		git("add", "lib/input");
		git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
		await run(root, command => control(root, command, signal()));
	} finally {
		if (old === undefined) delete process.env.OMP_OMNIGENT_STATE_DIR;
		else process.env.OMP_OMNIGENT_STATE_DIR = old;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("pinned jobs keep their baseline across parent drift and refuse fallback or publishing to a different tree", () => fixture(async (root, action) => {
	const baseSha = (await repository(root)).base;
	const snapshot = await prepareSnapshot(root, { baseSha });
	const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
	writeFileSync(join(root, "lib/input"), "new tip\n");
	git("add", "lib/input");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "advance");
	await action("verify test -f lib/new");
	const { job, path } = await beginJob(root, "owner", agy, { agent: "Writer", snapshot });
	assert.equal(readFileSync(join(path, "lib/input"), "utf8"), "base\n");
	await finishJob(job, signal());
	const again = await beginJob(root, "owner", agy, { previous: job.id, agent: "Writer", pinned: true });
	assert.equal(again.path, path);
	writeFileSync(join(path, "lib/new"), "worker\n");
	assert.match((await finishJob(again.job, signal()))!, /retained/);
	const report = await snapshotReport(root, { work: job.id, agent: "Writer" });
	assert.ok(report?.includes(baseSha) && report.includes(snapshot.info.treeSha) && report.includes("workerPatch="));
	await assert.rejects(action(`merge ${job.id}`), /pinned tree/);
	assert.equal(existsSync(join(root, "lib/new")), false);
	await action(`discard ${job.id}`);
	await assert.rejects(beginJob(root, "owner", agy, { previous: job.id, pinned: true }), /Pinned checkout unavailable/);
	const plain = await beginJob(root, "plain", agy);
	assert.equal(readFileSync(join(plain.path, "lib/input"), "utf8"), "new tip\n");
}), 15000);

test("refresh refuses a busy or changed session and preserves the previous checkout and export", () => fixture(async (root, action) => {
	const snapshot = await prepareSnapshot(root, { baseSha: (await repository(root)).base });
	const store = new Store(root, "writer");
	const { job, path } = await beginJob(root, store.path, agy, { agent: "Author", snapshot });
	const target = { work: job.id, agent: "Author" };
	const binding = { workspace: path, id: "b".repeat(32), host: "local", url: "local", route: { harness: agy, model: "helium" } } as const;
	const record = { binding, work: { id: job.id, source: root, pinned: true }, last: { key: "first", external: "session" } };
	store.save(record);
	const refresh = () => refreshJob(root, target, snapshot, async (_job, journal) => {
		assert.equal(journal.last?.external, "session");
	});
	await assert.rejects(refresh(), /completed/);
	writeFileSync(join(path, "candidate"), "before refresh\n");
	await finishJob(job, signal());
	store.save({ ...record, pending: { key: "unknown" } });
	await assert.rejects(refresh(), /confirmed dispatch/);
	store.save(record);
	await assert.rejects(refreshJob(root, target, snapshot, async () => { throw new Error("still running"); }), /still running/);
	assert.equal(readFileSync(join(path, "candidate"), "utf8"), "before refresh\n");
	const { archive } = await refresh();
	assert.equal(readFileSync(join(archive, "work/candidate"), "utf8"), "before refresh\n");
	assert.match(readFileSync(join(archive, "changes.patch"), "utf8"), /\+before refresh/);
	assert.equal(existsSync(join(path, "candidate")), false);
	assert.deepEqual(store.load(), record);
	await action("cleanup");
	assert.ok(existsSync(path));
	const next = await beginJob(root, store.path, agy, { previous: job.id, pinned: true, agent: "Author" });
	assert.equal(next.path, path);
	await finishJob(next.job, signal());
	await action(`discard ${job.id}`);
}), 15000);

test("only completed, unchanged, standalone workers can move from HEAD to a sticky pin", () => fixture(async (root, action) => {
	const snapshot = await prepareSnapshot(root, { baseSha: (await repository(root)).base });
	await action("policy manual");
	for (const agent of ["BusyBatch", "PendingEdits", "Idle"]) {
		const store = new Store(root, agent);
		const batch = agent === "BusyBatch" ? { id: "pair", size: 2 } : undefined;
		const { job, path } = await beginJob(root, store.path, agy, { agent, batch });
		const binding = { workspace: path, id: "b".repeat(32), host: "local", url: "local", route: { harness: agy, model: "helium" } } as const;
		store.save({ binding, work: { id: job.id, source: root }, last: { key: "first", external: "original" } });
		if (agent === "PendingEdits") writeFileSync(join(path, "unpublished"), "keep");
		await finishJob(job, signal());
		const target = { agent, work: job.id };
		const refresh = () => refreshJob(root, target, snapshot, async (_, journal) => { assert.equal(journal.last?.external, "original"); });
		if (agent !== "Idle") {
			await assert.rejects(refresh(), /no pending changes or batch/);
			assert.ok(!store.load()?.work?.pinned);
			if (!batch) assert.equal(readFileSync(join(path, "unpublished"), "utf8"), "keep");
			continue;
		}
		const { archive } = await refresh();
		assert.equal(store.load()?.work?.pinned, true);
		assert.equal(store.load()?.binding.id, binding.id);
		assert.equal(readFileSync(join(archive, "work/lib/input"), "utf8"), "base\n");
		await action("policy verified");
		const next = { previous: job.id, agent, pinned: store.load()!.work!.pinned };
		const follow = await beginJob(root, store.path, agy, next);
		assert.equal(follow.job.policy, "manual");
		writeFileSync(join(path, "solo"), "worker");
		assert.match((await finishJob(follow.job, signal()))!, /workerPatch/);
		assert.ok(!existsSync(join(root, "solo")));
		await action(`discard ${job.id}`);
		await assert.rejects(beginJob(root, store.path, agy, next), /Pinned checkout unavailable/);
	}
}), 15000);

test("an acknowledged but interrupted Claude follow-up exposes the earlier export without making it current", () => fixture(async (root, action) => {
	const store = new Store(root, "author"), book = new Transcripts(null);
	const snapshot = await prepareSnapshot(root, { baseSha: (await repository(root)).base });
	const route = { harness: "claude-native", model: "claude-haiku-5-5" } as const;
	const agent = "Runtime";
	const first = await beginJob(root, store.path, route.harness, { agent, snapshot });
	const work = first.job.id;
	writeFileSync(join(first.path, "before"), "earlier\n");
	await finishJob(first.job, signal());
	const later = await beginJob(root, store.path, route.harness, { agent, previous: work, pinned: true });
	writeFileSync(join(later.path, "after"), "not exported\n");
	store.save({ binding: { id: "b".repeat(32), route, url: "local", workspace: "/workspace", host: "local" },
		work: { id: work, source: root, pinned: true }, last: { key: "first", external: "original" }, pending: { key: "next", inputId: "ack" } });
	interruptJob(later.job, new Error("lost guest"));
	book.start(work, agent, "haiku", route, "next").finish("unconfirmed");
	try {
		const info = await inspectRetained(root, book, agent);
		assert.match(info, /input acknowledged; completion unconfirmed/);
		assert.match(info, /retainedPatch=.*changes.patch · earlier turn only/);
		assert.doesNotMatch((await snapshotReport(root, { agent, work }))!, /workerPatch=/);
		const patch = readFileSync(join(later.job.dir, "changes.patch"), "utf8");
		assert.match(patch, /earlier/);
		assert.doesNotMatch(patch, /not exported/);
		await assert.rejects(resumeWorker(root, book, agent, signal()), /unconfirmed/);
		await assert.rejects(action(`merge ${work}`), /Only captured/);
	} finally { book.close(); }
}));

test("a lost binding cannot launch on HEAD; a VM stop failure cannot hide the original fault", () => fixture(async (root, action) => {
	const worker = new Worker(root, "broken", () => {}, { agent: "Author" });
	const model = { id: "haiku", name: "Haiku", target: "claude-haiku-5-5", pin: false, levels: ["low"], level: "low" };
	const send = (content: string) => worker.step(model, { messages: [{ role: "user", timestamp: 1, content }] }, { sessionId: "broken", cursorRole: "main" });
	const check = spyOn(container, "checkContainer").mockResolvedValue(undefined);
	const connect = spyOn(container, "connectGuest").mockRejectedValue(new Error("tunnel lost"));
	const stop = spyOn(container, "stopContainer").mockRejectedValue(new Error("stop timed out"));
	try {
		await assert.rejects(send("Complete assignment thoroughly: Edit file.\nOmni-Snapshot: aabbccddeeff0011"), /launch binding/);
		assert.equal(check.mock.calls.length, 0);
		await assert.rejects(send("Edit file."), /tunnel lost.*stop also failed: stop timed out/);
		assert.match(await action("status"), /tunnel lost.*stop also failed: stop timed out/);
		assert.ok(!worker.journal);
	} finally { stop.mockRestore(); connect.mockRestore(); check.mockRestore(); await worker.stop(); }
}));

test("verified batches land once, only after both workers and an independent check pass", () => fixture(async (root, action) => {
	await action("verify test -f first && test -f second && echo stray > generated");
	const batch = { id: "combined", size: 2 };
	const [one, two] = await Promise.all([beginJob(root, "a", agy, { batch }), beginJob(root, "b", agy, { batch })]);
	assert.notEqual(one.path, two.path);
	writeFileSync(join(one.path, "first"), "one");
	writeFileSync(join(two.path, "second"), "two");
	assert.match((await finishJob(one.job, signal()))!, /waiting/);
	assert.equal(existsSync(join(root, "first")), false);
	assert.match((await finishJob(two.job, signal()))!, /Merged/);
	assert.equal(readFileSync(join(root, "first"), "utf8"), "one");
	assert.equal(readFileSync(join(root, "second"), "utf8"), "two");
	for (const path of [one.path, two.path, join(root, "generated")]) assert.equal(existsSync(path), false);
}));

test("failed gate, dirty checkout and missing check all preserve reviewable work; only successful retry lands", () => fixture(async (root, action) => {
	const { job, path } = await beginJob(root, "author", agy);
	writeFileSync(join(path, "lib/input"), "candidate\n");
	await assert.rejects(finishJob(job, signal()), /No verification command/);
	assert.match(await action(`diff ${job.id}`), /\+candidate/);
	await action(`verify echo unsafe > '${root}/forbidden'`);
	await assert.rejects(action(`merge ${job.id}`), /Verification failed/);
	assert.equal(existsSync(join(root, "forbidden")), false);
	assert.match(await action("status"), /checks-failed/);
	await action("cleanup");
	assert.equal(readFileSync(join(root, "lib/input"), "utf8"), "base\n");
	writeFileSync(join(root, "lib/input"), "user\n");
	await action("verify grep -qx candidate lib/input");
	await assert.rejects(action(`merge ${job.id}`), /clean/);
	assert.equal(readFileSync(join(root, "lib/input"), "utf8"), "user\n");
	writeFileSync(join(root, "lib/input"), "base\n");
	assert.match(await action(`merge ${job.id}`), /Merged/);
	assert.equal(readFileSync(join(root, "lib/input"), "utf8"), "candidate\n");
	await assert.rejects(action(`merge ${job.id}`), /Unknown/);
}));

test("the owning worker gets check feedback and one correction retests both retained patches", () => fixture(async (root, action) => {
	await action("verify grep -qx fixed first && grep -qx ready second || { echo 'expected fixed + ready' >&2; exit 1; }");
	const batch = { id: "correction", size: 2 };
	const first = await beginJob(root, "a", agy, { batch });
	const second = await beginJob(root, "b", agy, { batch });
	writeFileSync(join(first.path, "first"), "wrong\n");
	writeFileSync(join(second.path, "second"), "ready\n");
	await finishJob(first.job, signal());
	await assert.rejects(finishJob(second.job, signal()), /expected fixed/);
	assert.equal(existsSync(join(root, "second")), false);
	const retry = await beginJob(root, "a", agy, { previous: first.job.id });
	assert.equal(retry.path, first.path);
	assert.match(retry.feedback!, /expected fixed/);
	writeFileSync(join(retry.path, "first"), "fixed\n");
	assert.match((await finishJob(retry.job, signal()))!, /Merged/);
	assert.equal(readFileSync(join(root, "first"), "utf8"), "fixed\n");
	assert.equal(readFileSync(join(root, "second"), "utf8"), "ready\n");
}));
test("manual and never policies, scoped work, cancellation, concurrent ownership and discard", () => fixture(async (root, action) => {
	await action("scope lib");
	await action("policy manual");
	await assert.rejects(action("scope .."), /inside/);
	const { job, path } = await beginJob(root, "task", agy);
	assert.equal(path, join(job.dir, "work/lib"));
	await assert.rejects(beginJob(root, "task", agy), /already active/);
	await assert.rejects(action(`discard ${job.id}`), /running/);
	writeFileSync(join(path, "new"), "manual");
	assert.match((await finishJob(job, signal()))!, /retained/);
	assert.equal(existsSync(join(root, "lib/new")), false);
	await action("policy never");
	await assert.rejects(action(`merge ${job.id}`), /disabled/);
	await action(`discard ${job.id}`);
	assert.equal(existsSync(path), false);
	const next = await beginJob(root, "other", agy);
	writeFileSync(join(next.path, "unfinished"), "pending");
	const abort = AbortSignal.abort(new Error("cancelled"));
	await assert.rejects(finishJob(next.job, abort), /cancelled/);
	interruptJob(next.job, abort.reason);
	await action("cleanup");
	assert.match(await action("status"), /cancelled/);
	assert.equal(existsSync(join(root, "lib/unfinished")), false);
	await action("policy verified");
	await assert.rejects(action(`merge ${next.job.id}`), /Only captured/);
	await assert.rejects(beginJob(root, "other", agy, { previous: next.job.id }), /Interrupted worker/);
	await assert.rejects(action("discard ../repo"), /full work ID/);
	await action(`discard ${next.job.id}`);
}));

test("rearm only an owned, idle conversation; retain its checkout, batch, policy and replay guard", () => fixture(async (root, action) => {
	const store = new Store(root, "writer");
	const book = new Transcripts(null);
	const agent = "Writer", batch = { id: "peers", size: 2 };
	await action("policy manual");
	const { job, path } = await beginJob(root, store.path, agy, { agent, batch });
	const session = "c".repeat(32), external = "original";
	const route = { harness: agy, model: "gemini-helium-low" } as const;
	const binding = { id: session, host: "local", workspace: path, url: "local", route };
	const record = { binding, work: { id: job.id, source: root }, cancelled: { key: "interrupted", external } };
	store.save(record);
	const state = { id: session, host_id: binding.host, workspace: path, harness: agy, status: "idle",
		external_session_id: external, runner_online: false, archived: false, terminal_pending: false };
	const prepare = () => resumeWorker(root, book, agent, signal());
	const calls = spyOn(globalThis, "fetch");
	try {
		await assert.rejects(prepare(), /this OMP session/);
		book.start(job.id, agent, "helium", route, "interrupted").finish("interrupted");
		await assert.rejects(prepare(), /No interrupted/);
		writeFileSync(join(path, "partial"), "do not drop");
		interruptJob(job, new Error("cancelled"));
		await action("policy verified");
		await action("scope lib");
		await assert.rejects(prepare(), /scope/);
		await action("scope .");
		store.save({ ...record, pending: { key: "unconfirmed" } });
		await assert.rejects(prepare(), /unconfirmed/);
		store.save(record);
		assert.equal(calls.mock.calls.length, 0);
		for (const patch of [
			{ external_session_id: "different" }, { host_id: "foreign" }, { archived: true }, { status: "running" },
			{ pending_inputs: [1] }, { pending_elicitations: [1] }, { blocked_on: "permission" },
			{ background_task_count: 1 }, { active_response_id: "running" }, { terminal_pending: true },
		]) {
			calls.mockResolvedValueOnce(Response.json({ ...state, ...patch }));
			await assert.rejects(prepare());
			assert.equal(book.latest(agent)?.status, "interrupted");
		}
		store.save({ binding, work: record.work });
		calls.mockResolvedValueOnce(Response.json(state));
		await assert.rejects(prepare(), /No saved AGY conversation/);
		store.save(record);
		calls.mockResolvedValueOnce(Response.json(state));
		assert.match(await prepare(), /No prompt sent/);
		assert.ok(calls.mock.calls.every(([url, init]) => String(url).endsWith("include_items=false&include_usage=false") && !init?.method));
		assert.deepEqual(store.load(), record);
		await action("cleanup");
		await assert.rejects(action(`merge ${job.id}`), /Only captured/);
		const args = { previous: job.id, binding: session, agent };
		await assert.rejects(beginJob(root, store.path, agy, { ...args, binding: "wrong" }), /different worker/);
		const next = await beginJob(root, store.path, agy, args);
		assert.equal(next.path, path);
		assert.equal(readFileSync(join(next.path, "partial"), "utf8"), "do not drop");
		assert.deepEqual(next.resume, { session, external, key: "interrupted" });
		assert.equal(next.job.policy, "manual");
		assert.deepEqual(next.job.batch, batch);
		interruptJob(next.job, new Error("stopped again"));
		await assert.rejects(beginJob(root, store.path, agy, args), /Interrupted worker/);
	} finally { calls.mockRestore(); book.close(); }
}), 15000);

test("a narrower approval or a failed peer prevents automatic publication", () => fixture(async (root, action) => {
	await action("verify test -f other");
	const task = await beginJob(root, "solo", agy);
	writeFileSync(join(task.path, "other"), "no");
	await action("scope lib");
	assert.match((await finishJob(task.job, signal()))!, /retained/);
	await assert.rejects(action(`merge ${task.job.id}`), /approved path/);
	assert.equal(existsSync(join(root, "other")), false);
	await action("scope .");
	const batch = { id: "pending", size: 2 };
	const first = await beginJob(root, "one", agy, { batch });
	const second = await beginJob(root, "two", agy, { batch });
	interruptJob(second.job, new Error("cancel"));
	writeFileSync(join(first.path, "other"), "pending");
	assert.match((await finishJob(first.job, signal()))!, /No partial merge/);
	assert.equal(existsSync(join(root, "other")), false);
}));

const day = 86_400_000;
async function completed(root: string, owner: string) {
	const item = await beginJob(root, owner, agy);
	const proc = Bun.spawn(["/usr/bin/true"]);
	await proc.exited;
	item.job.pid = proc.pid;
	await finishJob(item.job, signal());
	return item;
}

test("an idle sibling is collectible after its batch merges, but not before", () => fixture(async (root, action) => {
	await action("verify test -s lib/input");
	const batch = { id: "mixed", size: 2 };
	const reader = await beginJob(root, "reader", agy, { batch });
	const writer = await beginJob(root, "writer", agy, { batch });
	const exited = Bun.spawn(["/usr/bin/true"]);
	await exited.exited;
	reader.job.pid = exited.pid;
	await finishJob(reader.job, signal());
	const now = Date.now() + 8 * day;
	assert.equal((await collect({ now })).removed, 0);
	writeFileSync(join(writer.path, "lib/input"), "merged\n");
	assert.match((await finishJob(writer.job, signal()))!, /Merged/);
	assert.equal(readFileSync(join(root, "lib/input"), "utf8"), "merged\n");
	assert.equal((await collect({ now })).removed, 1);
	assert.ok(!existsSync(reader.path));
}), 15000);

test("idle-disk release requires a clean capture; only private checkpoints age out with the checkout", () => fixture(async (root, action) => {
	await action("policy manual");
	const exited = Bun.spawn(["/usr/bin/true"]);
	await exited.exited;
	const clean = await beginJob(root, "reader", "claude-native");
	const edited = await beginJob(root, "author", "claude-native");
	const unsafe = await beginJob(root, "unsafe", "claude-native");
	const releases: string[] = [];
	writeFileSync(join(edited.path, "lib/input"), "pending\n");
	for (const { job } of [clean, edited, unsafe]) {
		job.pid = exited.pid;
		await finishJob(job, signal(), false, async () => { releases.push(job.id); });
	}
	assert.deepEqual(releases, [clean.job.id, unsafe.job.id]);
	writeFileSync(join(clean.job.dir, checkpointName), "saved", { mode: 0o600 });
	symlinkSync(join(edited.path, "lib/input"), join(unsafe.job.dir, checkpointName));
	const now = Date.now() + 8 * day;
	assert.equal((await collect({ now: now - 2 * day })).removed, 0);
	assert.equal((await collect({ now, dryRun: true })).removed, 1);
	assert.ok(existsSync(clean.path));
	assert.equal((await collect({ now })).removed, 1);
	assert.ok(!existsSync(clean.path) && existsSync(unsafe.path));
	assert.equal(readFileSync(join(edited.path, "lib/input"), "utf8"), "pending\n");
}), 15000);

test("global GC respects live owners, project locks, age, dry-run and independent projects", () => fixture(async root => {
	const other = join(dirname(root), "other");
	execFileSync("/usr/bin/git", ["clone", "-q", "--no-local", "--", root, other]);
	const a = await completed(root, "first");
	const b = await completed(other, "second");
	const live = await beginJob(root, "live", agy);
	await finishJob(live.job, signal());
	const now = Date.now() + 8 * day;
	assert.equal((await collect({ now: now - 2 * day })).removed, 0);
	const plan = await collect({ now, dryRun: true });
	assert.equal(plan.removed, 2);
	assert.ok(existsSync(a.path) && existsSync(b.path));
	await lockFile(join(stateRoot(), "gc.lock"), 0, async () => {
		await assert.rejects(collect({ now }), LockBusy);
	});
	await lockFile(join(dirname(a.job.dir), "integration.lock"), 0, async () => {
		const pass = await collect({ now });
		assert.ok(pass.notes.some(s => s.includes("busy")));
		assert.ok(existsSync(a.path) && !existsSync(b.path));
	});
	assert.equal((await collect({ now })).removed, 1);
	assert.equal((await collect({ now })).removed, 0);
	assert.ok(!existsSync(a.path) && existsSync(live.path));
}), 15000);

test("global GC preserves post-capture edits, ignored data, index-only changes, batches and unsafe paths", () => fixture(async root => {
	const edited = await completed(root, "edited");
	writeFileSync(join(edited.path, "lib/input"), "not published");
	const ignored = await completed(root, "ignored");
	mkdirSync(join(ignored.path, ".git/info"), { recursive: true });
	writeFileSync(join(ignored.path, ".git/info/exclude"), "notes");
	writeFileSync(join(ignored.path, "notes"), "private");
	const staged = await completed(root, "staged");
	writeFileSync(join(staged.path, "lib/input"), "only in index");
	execFileSync("/usr/bin/git", ["add", "lib/input"], { cwd: staged.path });
	writeFileSync(join(staged.path, "lib/input"), "base\n");
	const legacy = await completed(root, "legacy");
	rmSync(join(legacy.job.dir, "origin.json"));
	const store = new Store(root, "busy");
	const pending = await completed(root, store.path);
	store.save({ binding: { workspace: pending.path, id: "b".repeat(32), url: "local", host: "test",
		route: { harness: agy, model: "helium" } }, work: { id: pending.job.id, source: root }, pending: { key: "sent" } });
	const peer = await beginJob(root, "peer", agy, { batch: { id: "partial", size: 2 } });
	peer.job.pid = staged.job.pid;
	await finishJob(peer.job, signal());
	symlinkSync(root, join(dirname(edited.job.dir), "eeeeeeeeeeeeeeee"));
	const pass = await collect({ now: Date.now() + 8 * day });
	assert.equal(pass.removed, 0);
	assert.match(pass.notes.join("\n"), /unconfirmed dispatch/);
	assert.match(pass.notes.join("\n"), /unfinished batch/);
	assert.match(pass.notes.join("\n"), /unsafe job/);
	assert.equal(readFileSync(join(edited.path, "lib/input"), "utf8"), "not published");
	assert.equal(readFileSync(join(ignored.path, "notes"), "utf8"), "private");
	assert.equal(execFileSync("/usr/bin/git", ["show", ":lib/input"], { cwd: staged.path, encoding: "utf8" }), "only in index");
	assert.equal(readFileSync(join(root, "lib/input"), "utf8"), "base\n");
}), 15000);

test("a blocked patch survives collection even when the original checkout becomes clean", () => fixture(async (root, action) => {
	await action("verify grep -qx candidate lib/input");
	const { job, path } = await beginJob(root, "retained", agy);
	const proc = Bun.spawn(["/usr/bin/true"]);
	await proc.exited;
	job.pid = proc.pid;
	writeFileSync(join(path, "lib/input"), "candidate\n");
	writeFileSync(join(root, "lib/input"), "local\n");
	await assert.rejects(finishJob(job, signal()), /clean/);
	writeFileSync(join(root, "lib/input"), "base\n");
	const pass = await collect({ now: Date.now() + 20 * day });
	assert.equal(pass.removed, 0);
	assert.match(await action(`diff ${job.id}`), /\+candidate/);
	assert.match(await action(`merge ${job.id}`), /Merged/);
	assert.equal(readFileSync(join(root, "lib/input"), "utf8"), "candidate\n");
}));

test("image selection rejects stale manifests before allocating Claude work, not native agy", () => fixture(async (root, control) => {
	await assert.rejects(manageImage(root, "build", undefined, signal()), /No supported committed/);
	savePrivate(join(project(root), "image.json"), { name: "obsolete", base: baseImage, inputs: "previous lockfile" });
	await assert.rejects(beginJob(root, "claude", "claude-native"), /dependencies or sandbox changed/);
	assert.doesNotMatch(await control("status"), /Apple Container/);
	const mac = await beginJob(root, "native", agy);
	assert.equal(mac.job.harness, agy);
	assert.equal(mac.job.image, undefined);
	await finishJob(mac.job, signal());
	await manageImage(root, "reset", undefined, signal());
	const { job } = await beginJob(root, "claude", "claude-native");
	assert.equal(job.image?.name, baseImage);
}));

test("skill grants are exact, Markdown only and cannot escape to host files", () => fixture(async root => {
	const baseDir = join(root, "lib");
	const filePath = join(baseDir, "SKILL.md");
	writeFileSync(filePath, "trusted text");
	writeFileSync(join(baseDir, "note.md"), "allowed");
	symlinkSync(join(root, "lib/input"), join(baseDir, "redirect.md"));
	const skill = { name: "fixture", filePath, baseDir, description: "demo", source: "user" };
	const read = skillReader([skill, { ...skill, name: "hidden", hide: true }]);
	assert.deepEqual(read("skill://fixture").content, [{ type: "text", text: "trusted text" }]);
	assert.deepEqual(read("skill://fixture/note.md").content, [{ type: "text", text: "allowed" }]);
	for (const url of ["skill://hidden", "skill://fixture/../top.md", "skill://fixture/redirect.md", "skill://fixture/input", "ssh://fixture", "skill://fixture/%2e%2e/top.md"]) {
		assert.equal(read(url).isError, true, url);
	}
}));
