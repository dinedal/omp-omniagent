import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dir, fixture, root, run, trace } from "./omp";
import { control } from "../src/jobs";

const first = process.argv[2] === "agy" ? "helium" : process.argv[2];
if (first !== "helium" && first !== "haiku") throw new Error("Specify agy or haiku");
const next = first === "helium" ? "neon" : "sonnet";
const tag = randomUUID().slice(0, 8);
const { cwd } = fixture({ "package.json": JSON.stringify({ name: "omp-omniagent" }) });
console.log(`Live ${first} wake: ${dir}`);
const { messages } = await run(randomUUID(), "coord/wake", `Please test idle ${first} worker: ${tag}`, [
	"-e", join(root, "live/coordinator.ts"), "--tools", "task,read,write,wait,omni_transcript", "--models", `coord/wake,omnigent/${first},omnigent/${next}:low`,
], cwd);
const results = messages.filter(m => m.role === "toolResult");
const snapshots: string[] = [];
const history: string[] = [];
const writes: string[] = [];
for (const result of results) {
	const body = result.content.map(b => b.type === "text" ? b.text : "").join("\n");
	if (result.toolName === "omni_transcript") history.push(body);
	if (result.toolName === "write") writes.push(body);
	if (result.toolName === "read") {
		assert.match(body, /^# Writer \(idle\)/);
		snapshots.push(body.split("assistant:").at(-1)!.split("\n[irc]")[0]);
	}
	if (result.isError) throw new Error(`${result.toolName}: ${body.slice(0, 320)}`);
}
for (const [index, word] of ["FIRST", "SECOND", "THIRD"].entries()) {
	const answer = snapshots[index];
	assert.ok(answer?.includes(word) && answer.includes("omp-omniagent") && answer.includes(tag), `Missing ${word} answer: ${answer?.slice(-220)}`);
}
const records = trace(first);
const links = records.filter(r => r.event === "session").map(r => r.detail);
assert.equal(links.length, 3);
assert.equal(new Set(links.map(link => new URL(link).pathname)).size, 1);
assert.equal(new Set(records.filter(r => r.event === "worktree").map(r => r.detail.split(" ")[0])).size, 1);
const completed = records.filter(r => r.event === "completed").map(r => r.detail);
assert.equal(completed.length, 3);
assert.match(completed[0], first === "helium" ? /Gemini Helium \(Medium\)/ : /^claude-haiku-.* · medium$/);
assert.match(completed[1], first === "helium" ? /Gemini Helium \(Low\)/ : /^claude-haiku-.* · low$/);
assert.match(completed[2], first === "helium" ? /Gemini Neon \(Low\)/ : /^claude-sonnet-.* · low$/);
assert.match(writes[0], /effort: low[\s\S]*Next native turn/);
assert.ok(writes[2].includes(`omnigent/${next}`) && writes[2].includes("Next native turn"), writes[2]);
assert.match(history[0], /Writer · running .*active: .*medium/);
assert.ok(history[0].includes(`selected: omni-${first}:low`), history[0].split("\n")[0]);
assert.ok(history[1].includes(`selected: omni-${next}:low`) && history[1].includes(`reported: ${completed[1]}`), history[1].split("\n")[0]);
assert.ok(history[2].includes(`reported: ${completed[2]}`), "Missing native model receipt");
const work = records.find(r => r.event === "worktree")!.detail.split(" ")[0];
await control(cwd, `discard ${work}`, AbortSignal.timeout(20_000));
console.log(`PASS spawn effort, active-turn selection, idle IRC, /model alias, /effort, OMP and native history · ${completed.join(" → ")}`);
