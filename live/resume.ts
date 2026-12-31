import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { dir, fixture } from "./omp";
import { Worker } from "../src/worker";
import { catalogFor } from "../src/models";
import { listClaude, listGemini } from "../src/pickers";
import { control } from "../src/jobs";
import { resumeWorker } from "../src/recovery";
import { Transcripts, followUp } from "../src/transcript";
import { request } from "../src/api";

const claude = process.argv[2] === "haiku";
const target = claude ? catalogFor([], await listClaude()).get("haiku") : catalogFor(await listGemini(), []).get("helium");
const { cwd } = fixture({ "input.txt": "unchanged\n" });
const sessionId = randomUUID(), tag = sessionId.slice(0, 8), agent = "Reviewer";
const signal = AbortSignal.timeout(150_000);
const options = { sessionId, cursorRole: "main" as const, reasoning: ThinkingLevel.Low, signal };
const initial = { role: "user" as const, timestamp: 1, content: `Remember ${tag}. Call omp__todo with op=view now, then stop. No edits or commands.` };
const tools = [{ name: "todo", description: "Read the task list", parameters: { type: "object" as const, properties: { op: { type: "string" } } } }];
let transcripts = new Transcripts(dir);
const make = () => new Worker(cwd, sessionId, (event, detail) => console.log(event, detail), { agent, transcripts });
let worker = make();
console.log(`Live interruption: ${dir}`);
try {
	const step = await worker.step(target, { messages: [initial], tools }, options);
	assert.ok("type" in step && step.name === "todo");
	await worker.cancel();
	const stopped = worker.store.load()!;
	assert.ok(stopped.cancelled?.external && !stopped.pending);
	await worker.stop();
	transcripts.close();
	transcripts = new Transcripts(dir);
	assert.match(followUp(transcripts.latest(agent)!)!, /omni_resume/);
	worker = make();
	const follow = { messages: [initial, { role: "user" as const, attribution: "agent" as const, timestamp: 2, content: "Return ONLY the eight-character tag you remember. No tools, changes or commands." }] };
	await assert.rejects(worker.step(target, follow, options), /Interrupted worker/);
	assert.match(await resumeWorker(cwd, transcripts, agent, signal), /No prompt sent/);
	assert.deepEqual(worker.store.load(), stopped);
	const result = await worker.step(target, follow, options);
	assert.ok("text" in result && result.text.includes(tag));
	const after = worker.store.load()!;
	assert.equal(after.binding.id, stopped.binding.id);
	assert.equal(after.last?.external, stopped.cancelled.external);
	assert.equal(after.work!.id, stopped.work!.id);
	assert.equal(transcripts.latest(agent)?.status, "completed");
	if (!claude) {
		const { data } = await (await request(`/sessions/${after.binding.id}/items?type=message`, signal)).json();
		assert.equal(data.filter((m: { role: string }) => m.role === "user").length, 2);
	}
	await control(cwd, "cleanup", signal);
	console.log("PASS cancelled worker recovered in its original session and checkout; exactly one new assignment");
} finally { await worker.stop(); transcripts.close(); }
