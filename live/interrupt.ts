import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dir, fixture, root, run, trace } from "./omp";
import { request } from "../src/api";
import { control } from "../src/jobs";

const marker = randomUUID().slice(0, 8);
const { cwd } = fixture({ "input.txt": "unchanged\n" });
console.log(`Live OMP interruption: ${dir}`);
const { messages, text } = await run(randomUUID(), "coord/interrupt", `Interrupt fixture: ${marker}`, [
	"-e", join(root, "live/coordinator.ts"), "--tools", "task,wait,write,omni_transcript,omni_resume", "--models", "coord/interrupt,omnigent/helium:low",
], cwd);
const results = messages.filter(m => m.role === "toolResult");
const entries = (name: string) => results.filter(r => r.toolName === name).map(m => m.content.map(b => b.type === "text" ? b.text : "").join("\n"));
assert.match(entries("write")[1], /Not delivered.*omni_resume/);
assert.match(entries("omni_resume")[0], /No prompt sent/);
assert.match(text, /Reviewer · completed/);
assert.match([...entries("wait"), text].join("\n"), new RegExp(`RESUMED[^\\n]*${marker}`, "i"));
const records = trace();
const sessions = records.filter(r => r.event === "session");
assert.equal(sessions.length, 2);
assert.equal(sessions[1].detail, sessions[0].detail);
assert.equal(new Set(records.filter(r => r.event === "worktree").map(r => r.detail)).size, 1);
const id = new URL(sessions[0].detail).pathname.slice(3);
const signal = AbortSignal.timeout(10_000);
const { data } = await (await request(`/sessions/${id}/items?type=message`, signal)).json();
assert.equal(data.filter((m: { role: string }) => m.role === "user").length, 2);
await control(cwd, "cleanup", signal);
console.log("PASS real OMP kill, rejected delivery, omni_resume, IRC wake and native continuity with exactly two prompts");
