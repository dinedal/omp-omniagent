import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { checkpointName, connectGuest, workerVMs, stopContainer } from "../src/container";
import { control, type Job } from "../src/jobs";
import { catalogFor } from "../src/models";
import { listClaude } from "../src/pickers";
import { resumeWorker } from "../src/recovery";
import { Transcripts } from "../src/transcript";
import { project, read, stateRoot } from "../src/store";
import { Worker } from "../src/worker";
import { dir, fixture, receipt } from "./omp";

const { cwd } = fixture({ "input.txt": "untouched\n" });
const state = realpathSync(stateRoot());
assert.equal(state, join(cwd, "..", "bindings"));
const target = catalogFor([], await listClaude()).get("haiku");
const sessionId = randomUUID(), tag = randomUUID().slice(0, 8);
const transcripts = new Transcripts(dir);
const signal = AbortSignal.timeout(150_000);
const options = { sessionId, cursorRole: "main" as const, reasoning: ThinkingLevel.Low, signal };
async function turn(content: string, timestamp: number) {
	// A new Worker has no in-process transcript to fall back on.
	const worker = new Worker(cwd, sessionId, (event, detail) => {
		if (event === "retained") console.error(detail);
	}, { agent: "Reader", transcripts });
	try {
		const answer = await worker.step(target, { messages: [{ role: "user", content, timestamp }] }, options);
		assert.ok("text" in answer && answer.text.includes(tag), "Original Claude conversation did not recall the tag");
		return receipt(sessionId, cwd);
	} finally { await worker.stop(); }
}
console.log(`Live Claude disk retention: ${dir}`);
try {
	await control(cwd, "policy manual", signal);
	const first = await turn(`Remember the code ${tag}. Reply with only that code. Do not use tools or edit files.`, 1);
	const folder = join(project(cwd), first.job);
	assert.equal((await workerVMs(state)).size, 0, "A finished read-only task left a full stopped VM behind");
	const archive = join(folder, checkpointName);
	const info = statSync(archive);
	assert.equal(info.mode & 0o077, 0);
	assert.ok(info.size > 0 && info.size < 64 * 1024 * 1024);
	assert.match(await control(cwd, "status", signal), /checkpoint saved/);
	const job = read<Job>(join(folder, "job.json"))!;
	const endpoint = `http://127.0.0.1:49151/${randomUUID()}`;
	const restore = () => connectGuest(job, endpoint, signal, false, "resume");
	await assert.rejects(connectGuest(job, endpoint, signal, false, "pending"), /No prompt sent/);
	renameSync(archive, `${archive}.original`);
	await assert.rejects(turn("What code do you remember? Do not use tools.", 2), /checkpoint missing/);
	assert.deepEqual(receipt(sessionId, cwd), first);
	assert.equal(transcripts.latest(first.job)?.status, "interrupted");
	assert.match(transcripts.view({ agent: "Reader" }), /no prompt sent/);
	assert.match(transcripts.view({ agent: first.job }), new RegExp(`assistant: .*${tag}`));
	writeFileSync(archive, "truncated", { mode: 0o600 });
	await assert.rejects(restore(), /checkpoint transfer/);
	assert.equal(readFileSync(archive, "utf8"), "truncated");
	assert.equal((await workerVMs(state)).size, 0);
	renameSync(`${archive}.original`, archive);
	assert.match(await resumeWorker(cwd, transcripts, "Reader", signal), /No prompt sent/);
	console.log("PASS unconfirmed dispatch cannot roll back; missing or corrupt checkpoints preserve state without creating a replacement session");
	const again = "What code did you remember? Reply with only the code. No tools or changes.";
	assert.deepEqual(await turn(again, 3), first);
	assert.equal(transcripts.latest("Reader")?.status, "completed");
	assert.equal((await workerVMs(state)).size, 0);
	console.log(`PASS full VM removed after each idle turn · ${info.size} bytes saved · same native session and original code after recreation`);
	// Pending work must keep its original disk and be immune to finished-job cleanup.
	const change = join(folder, "work", "candidate.txt");
	writeFileSync(change, "isolated\n");
	assert.deepEqual(await turn(again, 4), first);
	assert.ok(!existsSync(archive), "Never replay an older snapshot over an unmerged turn");
	assert.equal((await workerVMs(state)).get(first.job)?.state, "stopped");
	await control(cwd, "cleanup", signal);
	assert.equal(readFileSync(change, "utf8"), "isolated\n");
	assert.ok(!existsSync(join(cwd, "candidate.txt")));
	assert.equal((await workerVMs(state)).get(first.job)?.state, "stopped");
	console.log("PASS unmerged candidate, checkout and stopped VM preserved");
} finally {
	transcripts.close();
	for (const vm of (await workerVMs(state)).values()) if (vm.owned) await stopContainer(vm.id, true, vm);
	rmSync(dir, { recursive: true, force: true });
}
