import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopContainer, workerVMs } from "../src/container";
import type { Job } from "../src/jobs";
import { identity, project, read, stateRoot } from "../src/store";
import { dir, env, fixture, flags, receipt, root, run, trace } from "./omp";

const installed = process.argv.includes("--global");
const { cwd, git } = fixture({ "tracked.txt": "committed\n" });
const state = realpathSync(stateRoot());
assert.equal(state, join(cwd, "..", "bindings"));
// Keep the detached worktree, its owning repo and the VM mounts inside one
// disposable fixture, even when the coordinator fails before reporting a path.
const childEnv: NodeJS.ProcessEnv = env;
childEnv.TMPDIR = state;
if (installed) {
	const index = flags.indexOf("--no-extensions");
	assert.deepEqual(flags.slice(index, index + 3), ["--no-extensions", "-e", root]);
	flags.splice(index, 3);
	delete childEnv.PI_CODING_AGENT_DIR;
}

async function invoke(session: string, action: string) {
	const { text } = await run(session, "coord/target", `Target smoke: ${action}`, [
		// Keep the normal OMP shell command mounts, including omni_target.
		"-e", join(root, "live/target-coordinator.ts"), "--models", "coord/target,omnigent/haiku:low,omnigent/helium:low",
	], cwd);
	return JSON.parse(text);
}

const file = (path: string, name: string) => readFileSync(join(path, name), "utf8");
function primary() {
	return {
		branch: git("symbolic-ref", "HEAD"), head: git("rev-parse", "HEAD"), index: git("ls-files", "--stage"),
		files: readdirSync(cwd).sort(), tracked: file(cwd, "tracked.txt"), added: file(cwd, "added.txt"),
	};
}

console.log(`Live OMP target (${installed ? "installed" : "local"}): ${dir}`);
try {
	writeFileSync(join(cwd, "tracked.txt"), "staged\n");
	git("add", "tracked.txt");
	writeFileSync(join(cwd, "tracked.txt"), "unstaged\n");
	writeFileSync(join(cwd, "added.txt"), "parent only\n");
	const before = primary();
	const session = randomUUID();
	const { active, path, baseSha } = await invoke(session, "create");
	assert.equal(active, true);
	assert.equal(baseSha, before.head);
	assert.equal(realpathSync(path), path);
	assert.ok(path.startsWith(`${state}/`), "Refusing to seed a worktree outside the disposable state");
	const linked = () => assert.ok(git("worktree", "list", "--porcelain").includes(`worktree ${path}\nHEAD ${before.head}\ndetached`));
	linked();
	assert.equal(git("-C", path, "status", "--porcelain"), "");
	assert.equal((await invoke(randomUUID(), "status")).active, false, "Target leaked to another session");
	const tracked = randomUUID().slice(0, 8), added = randomUUID().slice(0, 8);
	writeFileSync(join(path, "tracked.txt"), `${tracked}\n`);
	writeFileSync(join(path, "added.txt"), `${added}\n`, { flag: "wx" });
	const suffix = randomUUID().slice(0, 8);
	const result = await invoke(session, `dispatch ${before.head} ${suffix}`);
	assert.equal(result.path, path);
	const helium = `${added}-${suffix}\n`;
	assert.deepEqual(primary(), before, "Integration changed the source checkout");
	linked(); // Clear must leave the detached worktree and all uncommitted bytes intact.
	const expected = { "tracked.txt": `${tracked}\n`, "added.txt": `${added}\n`, "haiku.txt": `${tracked}\n`,
		"helium.txt": helium, "corrected.txt": helium, "final.txt": `${tracked}\n` };
	assert.deepEqual(readdirSync(path).sort(), [".git", ...Object.keys(expected)].sort());
	for (const [name, content] of Object.entries(expected)) assert.equal(file(path, name), content, name);

	const records = trace();
	const checkouts = records.filter(r => r.event === "worktree");
	assert.equal(checkouts.length, 4);
	const workers = new Set<string>();
	for (const id of new Set(checkouts.map(r => r.session))) {
		const native = receipt(id, cwd);
		const job = read<Job>(join(project(cwd), native.job, "job.json"));
		assert.ok(job?.agent);
		workers.add(job.agent);
		const haiku = job.agent === "Haiku";
		const turns = 2;
		assert.equal(job.target?.path, path);
		assert.equal(job.stage, "integrated");
		assert.deepEqual(job.files, [haiku ? "corrected.txt" : "final.txt"]);
		assert.equal(file(join(job.dir, "work"), haiku ? "helium.txt" : "corrected.txt"), helium, "Stale author checkout");
		const details = (event: string) => records.filter(r => r.session === id && r.event === event).map(r => r.detail);
		const routes = details("route");
		assert.equal(routes.length, turns);
		for (const route of routes) assert.match(route, haiku ? /^claude-haiku-[\d-]+ · low$/ : /^gemini-helium-low$/);
		const links = details("session").map(link => new URL(link).pathname);
		assert.equal(links.length, turns);
		assert.equal(new Set(links).size, 1, "Native session changed");
		const outcomes = details("integration");
		assert.equal(outcomes.length, turns);
		for (const outcome of outcomes) assert.match(outcome, /Applied to integration target/);
	}
	assert.deepEqual(workers, new Set(["Haiku", "Helium"]));
	console.log("PASS session-scoped target, parallel Haiku + Helium edits, same-conversation IRC correction, untouched dirty source and non-destructive clear");
} finally {
	for (const vm of (await workerVMs(state)).values()) {
		assert.ok(vm.owned && vm.project === identity(cwd), "Refusing to remove a foreign VM or its mounts");
		await stopContainer(vm.id, true, vm);
	}
	rmSync(dir, { recursive: true, force: true });
}
