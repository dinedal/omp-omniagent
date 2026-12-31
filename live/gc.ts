import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { bridge } from "../src/bridge";
import { connectGuest, guest, stopContainer, workerVMs } from "../src/container";
import { collect, scheduleGC, type Collection } from "../src/gc";
import { beginJob, finishJob, type Job } from "../src/jobs";
import { identity, Store, stateRoot } from "../src/store";

// Kill the owner, not a fake PID in a job record. No model, login or user project.
const signal = AbortSignal.timeout(90_000);
if (process.argv[2] === "owner") {
	const project = process.argv[3];
	assert.equal(realpathSync(stateRoot()), join(project, "..", "bindings"));
	const store = new Store(project, "lost");
	const { job } = await beginJob(project, store.path, "claude-native");
	const unavailable = () => ({ isError: true, content: [] });
	const channel = bridge({ tools: () => [], brief: unavailable, inbox: unavailable, send: async () => unavailable() });
	const vm = await connectGuest(job, channel.url, signal);
	await guest(job.id, ["test", "-f", "/workspace/base"], signal);
	assert.match((await collect({ dryRun: true })).notes.join("\n"), /live owner/);
	vm.close();
	process.exit(0);
}

const { fixture, dir } = await import("./omp");
const { cwd } = fixture({ base: "unchanged" });
const root = realpathSync(stateRoot());
assert.equal(root, join(cwd, "..", "bindings"));
const project = join(root, identity(cwd));
const containers = () => workerVMs(root);
const hour = 3_600_000;
console.log(`Live orphan GC: ${dir}`);
try {
	const child = Bun.spawn([process.execPath, import.meta.path, "owner", cwd], {
		env: { ...process.env, OMP_OMNIGENT_STATE_DIR: root }, stdout: "inherit", stderr: "inherit",
	});
	assert.equal(await child.exited, 0);
	const [vm] = (await containers()).values();
	assert.ok(vm?.owned && vm.state === "running" && vm.owner === child.pid, "Expected the labelled, mounted worker of the exited child");
	await assert.rejects(stopContainer(vm.id, false, { ...vm, work: join(vm.work, "different") }), /foreign or changed/);
	assert.equal((await containers()).get(vm.id)?.state, "running");
	assert.equal((await workerVMs(join(root, "other-profile"))).size, 0);
	const jobPath = join(project, vm.id, "job.json");
	const job = JSON.parse(readFileSync(jobPath, "utf8")) as Job;
	const store = new Store(cwd, "lost");
	store.save({ binding: { id: "5".repeat(32), workspace: "/workspace", host: "test", route: { harness: "claude-native", model: "haiku" }, url: "local" },
		work: { id: job.id, source: cwd }, pending: { key: "unconfirmed" } });
	unlinkSync(jobPath);
	const now = Date.now() - 3 * hour;
	assert.match((await collect({ dryRun: true, now })).notes.join("\n"), /grace/);
	assert.equal(existsSync(join(root, "gc.json")), false);
	assert.equal((await collect({ now: now + 2 * hour })).stopped, 0);
	assert.equal((await collect({ now: now + 3 * hour - 1 })).stopped, 0);
	assert.equal((await collect({ dryRun: true, now: now + 3 * hour })).stopped, 1);
	assert.equal((await containers()).get(vm.id)?.state, "running");
	// Compress the interval, not the production leases. First pass stops the
	// expired VM; the following pass must find its disk and pending journal.
	const results: Collection[] = [];
	await new Promise<void>((resolve, reject) => {
		const fail = setTimeout(() => { stop(); reject(new Error("Periodic GC did not finish")); }, 20_000);
		const stop = scheduleGC(result => {
			if (result) results.push(result);
			if (result && results.length < 2) return;
			stop();
			clearTimeout(fail);
			if (result) resolve(); else reject(new Error("Scheduled GC failed"));
		}, 25);
	});
	assert.equal(results[0].stopped, 1);
	assert.match(results[1].notes.join("\n"), /unconfirmed/);
	assert.equal((await containers()).get(vm.id)?.state, "stopped");
	const stale = now + 8 * 24 * hour;
	assert.match((await collect({ now: stale })).notes.join("\n"), /unconfirmed/);
	assert.equal(readFileSync(join(vm.work, "base"), "utf8"), "unchanged");
	console.log("PASS real orphan with lost job record · profile separation, 1h grace, dry-run, startup stop and periodic retention");
	store.forget();
	await finishJob(job, signal);
	assert.equal((await collect({ now: stale, dryRun: true })).removed, 1);
	assert.ok(existsSync(vm.work) && (await containers()).has(vm.id));
	assert.equal((await collect({ now: stale })).removed, 1);
	assert.ok(!existsSync(vm.work) && !(await containers()).has(vm.id));
	assert.equal((await collect({ now: stale })).removed, 0);
	console.log("PASS stopped VM and pristine checkout reclaimed together only after confirmation and age gate");
} finally {
	for (const vm of (await containers()).values()) if (vm.owned) await stopContainer(vm.id, true);
	rmSync(dir, { recursive: true, force: true });
}
