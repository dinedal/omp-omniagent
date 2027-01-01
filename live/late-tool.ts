import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Worker } from "../src/worker";
import { catalogFor } from "../src/models";
import { listClaude } from "../src/pickers";
import { control } from "../src/jobs";
import { Transcripts } from "../src/transcript";
import type { Result } from "../src/bridge";
import { dir, fixture, receipt } from "./omp";

const { cwd } = fixture({ input: "unchanged\n" });
const sessionId = randomUUID(), code = sessionId.slice(0, 8);
const target = catalogFor([], await listClaude()).get("haiku");
const signal = AbortSignal.timeout(100_000);
const options = { sessionId, cursorRole: "main" as const, reasoning: ThinkingLevel.Low, signal };
const book = new Transcripts(dir);
let parked: Promise<Result> | undefined;
let turns = 0;
const worker = new Worker(cwd, sessionId, event => {
	if (event !== "session") return;
	if (++turns !== 1) return;
	// Deliver a real OMP wait step, but let Claude finish independently, as
	// when its MCP client disconnects before OMP's four-minute wait expires.
	parked = worker.steps!.request("wait", {}, signal);
}, { agent: "Reader", transcripts: book });
try {
	const tool = await worker.step(target, { messages: [{ role: "user", timestamp: 1,
		content: `Remember the eight-character verification token ${code}. Reply with just that token. No tools or file changes.` }] }, options);
	assert.ok("type" in tool && tool.name === "wait" && parked);
	await parked;
	await new Promise(resolve => setImmediate(resolve));
	const original = receipt(sessionId, cwd);
	assert.match(book.view({ agent: "Reader" }), new RegExp(`assistant: .*${code}`));
	const result = { role: "toolResult" as const, toolName: tool.name, toolCallId: tool.id, content: [{ type: "text" as const, text: "No message from parent within 4m" }], isError: false, timestamp: 2 };
	for (const mismatch of [{ toolCallId: randomUUID() }, { toolName: "write" }]) {
		await assert.rejects(worker.step(target, { messages: [{ ...result, ...mismatch }] }, options), /Mismatched OMP tool result/);
	}
	const reply = await worker.step(target, { messages: [result] }, options);
	assert.ok("text" in reply && reply.text.includes(code));
	assert.equal(reply.responseId, worker.journal?.last?.responseId);
	await assert.rejects(worker.step(target, { messages: [result] }, options), /unpaired tool result/);
	assert.equal(turns, 1);
	assert.deepEqual(receipt(sessionId, cwd), original);
	console.log("PASS a real Claude reply arrived before the OMP wait result and was delivered once without a second turn");
	const reference = Array.from({ length: 108 }, (_, i) => `Document ${i}: no additional findings.`).join("\n");
	const body = `Background for reference only:\n${reference}\nReply with PARENT, one space, then the eight-character verification token from your previous answer. No tools.`;
	const follow = await worker.step(target, { messages: [{
		role: "user", attribution: "agent", timestamp: 3, parentIrc: { from: "Main", body },
		content: `[Wait interrupted by message]\n<irc from="parent" agent="Main">\n${body}\n</irc>`,
	}] }, options);
	assert.equal(turns, 2);
	assert.deepEqual(receipt(sessionId, cwd), original);
	assert.equal(book.latest("Reader")?.status, "completed");
	assert.ok("text" in follow);
	assert.equal(follow.text.trim(), `PARENT ${code}`);
	assert.doesNotMatch(book.view({ agent: "Reader" }), /requested the OMP assignment/);
	console.log("PASS long parent steer after a no-tools assignment returned the remembered token in the same session");
} finally {
	await worker.stop();
	book.close();
	await control(cwd, "cleanup", AbortSignal.timeout(20_000));
	rmSync(dir, { recursive: true, force: true });
}
