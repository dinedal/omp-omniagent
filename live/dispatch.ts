import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopContainer, workerVMs } from "../src/container";
import type { Job } from "../src/jobs";
import { project, read, stateRoot, Store } from "../src/store";
import { dir, fixture, receipt, root, run, trace } from "./omp";

const token = () => randomUUID().slice(0, 8);
const old = token(), seeded = token(), tip = token();
const { cwd, git } = fixture({ "base.txt": `${old}\n` });
const state = realpathSync(stateRoot());
assert.equal(state, join(cwd, "..", "bindings"));
const base = git("rev-parse", "HEAD");
const input = join(cwd, "base.txt");
writeFileSync(input, `${seeded}\n`);
writeFileSync(join(cwd, "seed.patch"), git("diff", "--binary", "--full-index", "--no-renames", "HEAD") + "\n");
writeFileSync(input, `${tip}\n`);
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "move parent");
console.log(`Live dispatch: mixed pinned / HEAD tasks and idle promotion · ${dir}`);
try {
	const { text, messages } = await run(randomUUID(), "coord/dispatch", `Dispatch ${base}`, [
		// --tools disables OMP's command mounts. Exercise the orchestrator's
		// normal shell interface, not just directly exposed extension tools.
		"-e", join(root, "live/coordinator.ts"),
		"--models", "coord/dispatch,omnigent/haiku:low",
	], cwd);
	assert.equal(text, "Dispatch verified");
	const results = messages.filter(m => m.role === "toolResult");
	const output = (tool: string) => results.filter(m => m.toolName === tool).map(m => m.content.map(c => c.type === "text" ? c.text : "").join("\n"));
	const refresh = JSON.parse(output("bash").find(s => s.includes('"archive":'))!.split("\n")[0]);
	const runs = trace();
	const checkouts = runs.filter(r => r.event === "worktree");
	assert.equal(checkouts.length, 5, "typo and duplicate must never reach a checkout");
	const workers = new Set<string>();
	for (const session of new Set(checkouts.map(r => r.session))) {
		const { job, model } = receipt(session, cwd);
		const j = read<Job>(join(project(cwd), job, "job.json"))!;
		workers.add(j.agent!);
		assert.match(model, /^claude-haiku-/);
		assert.equal(j.policy, "manual");
		assert.ok(new Store(cwd, session).load()?.work?.pinned);
		assert.equal(j.repo.snapshot?.baseSha, base);
		assert.equal(readFileSync(join(j.dir, "work/base.txt"), "utf8").trim(), j.agent === "Explicit" ? old : seeded);
		if (j.agent === "Idle") {
			assert.equal(job, refresh.work);
			assert.equal(readFileSync(join(refresh.archive, "work/base.txt"), "utf8").trim(), tip);
			const ids = runs.filter(r => r.event === "session" && r.session === session).map(r => new URL(r.detail).pathname);
			assert.equal(ids.length, 2);
			assert.equal(new Set(ids).size, 1, "promotion must retain the original native conversation");
		}
	}
	assert.deepEqual(workers, new Set(["Explicit", "Contract", "Idle", "ContextOnly"]));
	const delivered = output("wait").join("\n");
	for (const value of [old, seeded, tip]) assert.ok(delivered.includes(value), `missing token ${value}`);
	assert.equal(readFileSync(input, "utf8").trim(), tip);
	console.log("PASS session CLI, explicit selector, synthetic HEAD/tree, shared ref, unpinned HEAD, typo and duplicate refusals, same-session promotion and IRC");
} finally {
	for (const vm of (await workerVMs(state)).values()) if (vm.owned) await stopContainer(vm.id, true, vm);
	rmSync(dir, { recursive: true, force: true });
}
