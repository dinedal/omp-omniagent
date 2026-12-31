import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { control, type Job } from "../src/jobs";
import { project, read, Store } from "../src/store";
import { dir, fixture, receipt, root, run, trace } from "./omp";

const model = process.argv[2] === "agy" ? "helium" : "haiku";
const tag = randomUUID().slice(0, 8);
const { cwd } = fixture({ "input.txt": "unchanged\n" });
console.log(`Live parallel ${model} delegation: ${dir}`);
const { messages, text } = await run(randomUUID(), "coord/parallel", `Verify parallel ${model} ${tag}`, [
	"-e", join(root, "live/coordinator.ts"), "--tools", "task,write,wait,omni_transcript", "--models", `coord/parallel,omnigent/${model}:low`,
], cwd);
const lanes: { name: string; session: string; remote: boolean }[] = JSON.parse(text);
const [roster, ...followups] = messages.flatMap(m => m.role === "toolResult" && m.toolName === "omni_transcript" ?
	[m.content.map(b => b.type === "text" ? b.text : "").join("\n")] : []);
assert.equal(lanes.length, 10);
assert.equal(followups.length, lanes.filter(lane => lane.remote).length);
assert.ok(followups.length >= 2);
const work = new Set<string>(), batches = new Set<string>(), native = new Set<string>();
const records = trace();
for (const { name, session, remote } of lanes) {
	const { job, id } = receipt(session, cwd);
	const origin = read<Job>(join(project(cwd), job, "origin.json"));
	assert.equal(origin?.owner, new Store(cwd, session).path);
	assert.equal(origin.agent, name);
	assert.equal(origin.batch?.size, lanes.length);
	batches.add(origin.batch.id);
	work.add(job);
	native.add(id);
	const rows = roster.split("\n").filter(line => line.startsWith(`${name} · `));
	assert.equal(rows.length, 1, `${name}: ${rows.join("\n")}`);
	assert.ok(rows[0].includes(`completed · omni-${model}`) && rows[0].includes(`work ${job} · history://${name}?`), rows[0]);
	const links = records.filter(row => row.session === session && row.event === "session").map(row => new URL(row.detail).pathname);
	assert.equal(links.length, remote ? 2 : 1, name);
	assert.equal(new Set(links).size, 1, `${name} changed native session`);
	if (!remote) continue;
	const view = followups.find(body => body.startsWith(`${name} · completed`));
	assert.ok(view?.includes(`work ${job} ·`) && view.includes(`FIRST ${tag}-${name}`) && view.includes(`SECOND ${tag}-${name}`), view ?? name);
}
assert.equal(work.size, lanes.length);
assert.equal(native.size, lanes.length);
assert.equal(batches.size, 1);
await control(cwd, "cleanup", AbortSignal.timeout(30_000));
console.log(`PASS ${work.size} distinct sessions, jobs and transcript names in one batch; ${followups.length} threaded follow-ups retained the correct conversation`);
