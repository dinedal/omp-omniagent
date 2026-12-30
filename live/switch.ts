import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { dir, receipt, run, trace } from "./omp";

async function check(first: string, second: string, initialModel: RegExp, nextModel: RegExp) {
	const session = randomUUID();
	const tag = randomUUID().slice(0, 8);
	const flags = ["--tools", "read"];
	const before = await run(session, `omnigent/${first}`,
		`Use only your native file reader on package.json. Remember tag ${tag} for the next assignment. Return the exact package name and tag.`, flags);
	assert.ok(before.text.includes(tag) && before.text.includes("omp-omniagent"), before.text);
	assert.ok(!before.messages.some(m => m.role === "toolResult" && m.toolName === "read"));
	const state = receipt(session);
	assert.match(state.model, initialModel);
	console.log(`${state.model} · ${state.id}`);
	// A different OMP process must recover the same native conversation. No tag in the second request.
	const after = await run(session, `omnigent/${second}`,
		"Verify model-switch continuity. Without any file reads, repeat only the package name and tag from the previous assignment.", flags);
	assert.ok(after.text.includes(tag) && after.text.includes("omp-omniagent"), after.text);
	const links = trace().filter(r => r.session === session && r.event === "session").map(r => r.detail);
	assert.equal(links.length, 2);
	const resumed = receipt(session);
	assert.deepEqual({ ...resumed, model: state.model }, state);
	assert.match(resumed.model, nextModel);
	console.log(`PASS ${state.model} → ${resumed.model}: same OMP, checkout, Omnigent and native conversation, prior tag recalled`);
}

console.log(`Live switch run: ${dir}`);
const checks = {
	agy: () => check("helium", "neon", /Gemini Helium \(Low\)/, /Gemini Neon \(Low\)/),
	claude: () => check("haiku", "sonnet", /^claude-haiku-/, /^claude-sonnet-/),
};
const selected = process.argv[2];
const pending = Object.entries(checks).filter(([name]) => !selected || selected === name);
if (!pending.length) throw new Error("Expected agy or claude");
const results = await Promise.allSettled(pending.map(([, check]) => check()));
for (const result of results) if (result.status === "rejected") throw result.reason;
