import { randomUUID } from "node:crypto";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { dir, root, run, trace } from "./omp";

const nonce = randomUUID().slice(0, 8);
console.log(`Live handoff: ${dir}`);
const parent = randomUUID();
const { messages, errors } = await run(parent, "coord/handoff", `Run the worker handoff protocol: ${nonce}`, [
	"-e", join(root, "live/coordinator.ts"), "--tools", "task,read,write,wait", "--models", "coord/handoff,omnigent/helium:low,omnigent/haiku:low",
]);
const results = messages.filter(m => m.role === "toolResult");
for (const result of results) {
	const body = result.content.map(b => b.type === "text" ? b.text : "").join("\n");
	console.log(result.toolName, body.slice(0, 500));
	if (result.toolName === "read") assert.match(body, new RegExp(`ACK[^a-z0-9]{0,10}${nonce}`, "i"));
}
assert.ok(results.some(r => r.toolName === "wait"), errors);
assert.equal(results.filter(r => r.toolName === "read").length, 2);
const records = trace();
const sessions = records.filter(r => r.event === "session");
assert.equal(new Set(sessions.map(s => s.session)).size, 2);
for (const { session, detail } of sessions) {
	assert.notEqual(session, parent);
	const model = records.find(r => r.session === session && r.event === "completed")?.detail;
	const tools = records.filter(r => r.session === session && r.event === "tool").map(r => r.detail);
	console.log(model, tools.join(" → "), detail);
	assert.match(model ?? "", /^(Gemini Helium \(Low\)|claude-haiku-)/);
	assert.ok(tools.includes("write"));
	assert.ok(!tools.includes("read"));
}
assert.ok(records.some(r => r.event === "tool" && r.detail === "wait"));
console.log("PASS task → isolated native workers → direct IRC → wait → agent://");
