import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dir, fixture, root, run, trace } from "./omp";
import { control } from "../src/jobs";

const marker = randomUUID().slice(0, 8);
const second = process.argv[2] === "haiku" ? "haiku" : "helium";
const { cwd, git } = fixture({ "input.txt": "initial\n" });
const base = git("rev-parse", "HEAD");
const check = ["Left", "Right"].map(name => `grep -qx ${marker}-${name} ${name}.txt`).join(" && ");
await control(cwd, `verify ${check}`, AbortSignal.timeout(5000));
console.log(`Live OMP batch: ${dir}`);
const session = randomUUID();
const tools = ["-e", join(root, "live/coordinator.ts"), "--tools", "task,read,write,wait,omni_transcript", "--models", "coord/batch,omnigent/helium:low,omnigent/haiku:low"];
const { messages, errors, text } = await run(session, "coord/batch", `Run batch ${second} ${marker}`, tools, cwd);
assert.ok(messages.some(m => m.role === "toolResult" && m.toolName === "wait" && !m.isError), errors);
const records = trace();
const jobs = new Set(records.filter(r => r.event === "worktree").map(r => r.detail.split(" ")[0]));
assert.equal(jobs.size, 2, text);
const outcomes = records.filter(r => r.event === "integration").map(r => r.detail);
assert.equal(outcomes.length, 2, `${text}\n${errors}`);
assert.match(outcomes[0], /No partial merge/);
assert.ok(outcomes[1].startsWith("Merged") && [...jobs].every(id => outcomes[1].includes(id)), outcomes[1]);
assert.equal(git("rev-parse", "HEAD^^"), base);
assert.equal(git("status", "--porcelain"), "");
for (const name of ["Left", "Right"]) assert.equal(readFileSync(join(cwd, `${name}.txt`), "utf8").trim(), `${marker}-${name}`);
console.log(`PASS OMP task + wait · two isolated workers, one verification and one fast-forward · ${outcomes[1]}`);
const toolText = (name: string) => messages.flatMap(m => m.role === "toolResult" && m.toolName === name ?
	[m.content.map(b => b.type === "text" ? b.text : "").join("\n")] : []);
assert.match(toolText("task")[0], /omni_transcript.*history:\/\/Left/);
const [live, left, right] = toolText("omni_transcript");
assert.match(live, /· running ·/);
for (const [id, snapshot] of [["Left", left], ["Right", right]]) {
	assert.ok(snapshot.includes(`${id} · completed`), snapshot);
	assert.match(snapshot, /tool: .*write|tool: .*edit|tool: .*create/i);
	assert.ok(snapshot.includes(`${id}.txt`), snapshot);
	assert.doesNotMatch(snapshot, /Current OMP assignment:|oa_cred_|mcp-config/);
}
const reopened = await run(session, "coord/batch", "Inspect retained activity", tools, cwd);
assert.ok(reopened.text.includes("Right · completed") && reopened.text.includes("Right.txt"), reopened.text);
console.log("PASS named transcript links, live activity, both native edit logs and fresh-process lookup after worktree cleanup");
