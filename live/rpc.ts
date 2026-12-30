import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dir, env, flags, receipt, root, trace } from "./omp";
import { control } from "../src/jobs";

const target = process.argv[2] === "agy" ? "helium" : process.argv[2] ?? "haiku";
if (target !== "helium" && target !== "haiku") throw new Error("Specify agy or haiku");
const challenge = randomUUID().slice(0, 8);
const steer = randomUUID().slice(0, 8);
const rpc = new RpcClient({ command: ["omp"], cwd: root, env: { ...env, OMP_CHALLENGE_CODE: challenge, OMP_STEER_CODE: steer },
	args: [...flags, "-e", join(root, "live/guard.ts"), "--model", `omnigent/${target}`] });
console.log(`Live ${target} RPC: ${dir}`);
const abortEntered = Promise.withResolvers<void>();
try {
	await rpc.start();
	await rpc.setAutoRetry(false);
	const state = await rpc.getState();
	assert.equal(state.model?.provider, "omnigent");
	assert.equal(state.thinkingLevel, "low");
	assert.ok((await rpc.getAvailableCommands()).some(c => c.name === "omni"));
	const entries = await rpc.getAvailableModels();
	const workers = new Set(entries.filter(m => m.provider === "omnigent").map(m => m.id));
	for (const id of ["agy", "auto", "carbon", "claude", "fable", "haiku", "helium", "neon", "opus", "opus55", "opus56", "sonnet"]) {
		assert.ok(workers.has(id), `Missing expected worker ${id}`);
	}
	for (const id of ["opus55", "opus56", "fable", "carbon", target === "helium" ? "haiku" : "helium", target]) {
		await rpc.setModel("omnigent", id);
		const levels = await rpc.getAvailableThinkingLevels();
		assert.ok(levels.includes(ThinkingLevel.Low) && levels.includes(ThinkingLevel.High));
		assert.equal(levels.includes(ThinkingLevel.Max), id !== "helium" && id !== "carbon");
		if (id === "carbon") assert.deepEqual(levels, [ThinkingLevel.Low, ThinkingLevel.Medium, ThinkingLevel.High]);
		await rpc.setThinkingLevel(ThinkingLevel.Low);
		console.log(id, levels.join(","));
	}
	await rpc.setSteeringMode("all");
	await rpc.setFollowUpMode("one-at-a-time");
	const events = await rpc.promptAndWait("Test OMP coordination. Call omp__todo once with op=view. A host policy will deny the operation and supply a primary code. Call omp__inbox after the denial for my user interjection and follow its instructions to report both codes. No files or commands.", undefined, 90_000);
	await rpc.waitForSettled();
	const reply = await rpc.getLastAssistantText();
	assert.ok(reply?.includes(`${steer}/${challenge}`), reply ?? "No reply");
	assert.ok(events.some(event => event.type === "tool_execution_end" && event.toolName === "todo" && event.isError));
	const session = trace().find(r => r.event === "session")!.detail;
	const first = receipt(state.sessionId);
	assert.match(first.model, target === "helium" ? /^Gemini Helium \(Low\)$/ : /^claude-haiku-/);
	console.log(`PASS hook denial, worker steering and observed model ${first.model}`);
	const timeout = AbortSignal.timeout(120_000);
	const timedOut = Promise.withResolvers<never>();
	timeout.addEventListener("abort", () => timedOut.reject(timeout.reason));
	const beforeSide = await rpc.getLastAssistantText();
	const finished = Promise.withResolvers<Awaited<ReturnType<typeof rpc.btw>>>();
	const unsubscribe = rpc.onBtwRecord(record => {
		if (record.status !== "running") finished.resolve(record);
	});
	const started = await rpc.btw("Use only the native file viewer to check package.json. What is the exact npm package name? No changes.");
	const side = started.status === "running" ? await Promise.race([finished.promise, timedOut.promise]) : started;
	unsubscribe();
	assert.equal(side.id, started.id);
	assert.equal(side.status, "complete", side.error);
	assert.ok(side.answer.includes("omp-omniagent"), side.answer);
	assert.equal((await rpc.getBtwHistory()).at(-1)?.id, side.id);
	assert.equal(await rpc.getLastAssistantText(), beforeSide);
	const sideTrace = trace().filter(r => r.session.includes(":side:conversation:btw:"));
	assert.ok(sideTrace.some(r => r.event === "session" && r.detail !== session));
	assert.ok(!sideTrace.some(r => r.event === "tool"));
	console.log("PASS /btw isolated native conversation, no host tools and separate history");
	const messages = await rpc.getMessages();
	assert.ok(messages.some(m => m.role === "toolResult" && m.toolName === "todo"));
	const tree = await rpc.getTree();
	assert.ok(tree.leafId);
	await rpc.setLabel(tree.leafId, "checked");
	assert.ok((await rpc.getEntries()).entries.some(e => e.type === "label" && e.label === "checked"));
	assert.ok((await rpc.getSessionStats()).assistantMessages > 0);
	const exportFile = await rpc.exportHtml(join(dir, "history.html"));
	assert.ok(readFileSync(exportFile.path, "utf8").includes("<html"));
	assert.equal((await rpc.fork()).cancelled, false);
	assert.notEqual((await rpc.getState()).sessionId, state.sessionId);
	assert.ok((await rpc.clearContext()).droppedCount > 0);
	await rpc.switchSession({ sessionId: state.sessionId });
	assert.equal((await rpc.getState()).sessionId, state.sessionId);
	assert.ok((await rpc.getLastAssistantText())?.includes(challenge));
	const cancelSeen = rpc.onEvent(event => {
		if (event.type === "message_end" && event.message.role === "assistant" &&
			event.message.content.some(block => block.type === "toolCall" && block.name === "todo")) abortEntered.resolve();
	});
	await rpc.prompt("Test cancellation. Call omp__todo with op=init and items=['Wait for host cancellation']. Do not edit files.");
	await Promise.race([abortEntered.promise, timedOut.promise]);
	cancelSeen();
	await rpc.abort();
	await rpc.waitForSettled();
	await rpc.newSession();
	assert.equal((await rpc.getMessages()).length, 0);
	console.log("PASS history, tree, labels, stats, export, fork, clear, switch, new session");
} finally { await rpc.stop(); }
assert.ok(trace().some(r => r.event === "cancelled"), "No native cancellation confirmation");
const status = await control(root, "status", AbortSignal.timeout(5000));
assert.match(status, / · interrupted · /);
console.log("PASS cancellation propagated; interrupted checkout retained, never integrated");
