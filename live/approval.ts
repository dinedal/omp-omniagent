import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { dir, fixture } from "./omp";
import { request, snapshot } from "../src/api";
import { control } from "../src/jobs";
import { catalogFor } from "../src/models";
import { listGemini } from "../src/pickers";
import { Transcripts } from "../src/transcript";
import { Worker } from "../src/worker";

const file = `approval-${randomUUID().slice(0, 8)}.txt`;
const stamp = randomUUID().slice(0, 8);
const { cwd } = fixture({ [file]: stamp });
const signal = AbortSignal.timeout(150_000);
const profile = catalogFor(await listGemini(), []).get("helium");
const transcripts = new Transcripts(dir);
let approvals = 0;
const report = (event: string) => { if (event === "approval") approvals++; };
const worker = new Worker(cwd, randomUUID(), report, { agent: "Reviewer", transcripts });
const reader = new Worker(cwd, randomUUID(), report, { agent: "Reader", readOnlyAgent: true, transcripts });

async function ask(target: Worker, content: string, expected: string) {
	const result = await target.step(profile, { messages: [{ role: "user", timestamp: Date.now(), content }] },
		{ cursorRole: "main", sessionId: target.session, reasoning: ThinkingLevel.Low, signal });
	assert.ok("text" in result && result.text.includes(expected));
	assert.equal(approvals, 0);
	const { binding, work } = target.journal!;
	const state = await snapshot(binding.id, signal);
	assert.equal(state.workspace, binding.workspace);
	assert.ok(state.workspace.startsWith(`${realpathSync(dir)}/bindings/`) && state.workspace.endsWith(`/${work!.id}/work`));
	assert.equal(state.runner_online, false);
	assert.ok(!state.terminal_launch_args?.includes("--dangerously-skip-permissions"));
	return state;
}

console.log(`Live AGY modes: ${dir}`);
try {
	// Deliberately say "read-only": prose must not change the launch mode.
	const first = await ask(worker, "Read-only review. Use the native shell tool to run exactly ls once. Report the .txt filename. No edits or other tools.", file);
	assert.deepEqual(first.terminal_launch_args?.slice(-2), ["--mode", "auto"]);
	assert.match(transcripts.view({ agent: "Reviewer" }), /tool: (run_command|shell|bash|run_shell_command)\b/i);
	console.log("PASS auto mode handled ls without approval despite read-only task wording");

	// Recreate the previous release's stored flags on this stopped test session.
	const args = [...first.terminal_launch_args!];
	args[args.length - 1] = "accept-edits";
	const changed = await request(`/sessions/${first.id}`, signal, { method: "PATCH",
		headers: { "Content-Type": "application/json" }, body: JSON.stringify({ silent: true, terminal_launch_args: args }) });
	await changed.body?.cancel();
	assert.deepEqual((await snapshot(first.id, signal)).terminal_launch_args, args);
	const resumed = await ask(worker, "Repeat the previous filename from memory. No tools.", file);
	assert.equal(resumed.id, first.id);
	assert.equal(resumed.external_session_id, first.external_session_id);
	assert.deepEqual(resumed.terminal_launch_args, first.terminal_launch_args);
	console.log("PASS saved accept-edits worker resumed in auto on the same native conversation");

	const plan = await ask(reader, `Use the native file viewer to read ${file}. Report its contents.`, stamp);
	assert.deepEqual(plan.terminal_launch_args?.slice(-2), ["--mode", "plan"]);
	await control(cwd, "cleanup", signal);
	console.log("PASS explicitly read-only agent used native plan mode");
} finally {
	await Promise.all([worker.stop(), reader.stop()]);
	transcripts.close();
}
