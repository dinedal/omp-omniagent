import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dir, fixture, root, run, trace } from "./omp";
import { control } from "../src/jobs";

const marker = randomUUID().slice(0, 8);
const { cwd } = fixture({ "ordinary.txt": "untouched\n" });
console.log(`Live approval wake: ${dir}`);
const { messages, text } = await run(randomUUID(), "coord/blocked", `Review fixture: ${marker}`, [
	"-e", join(root, "live/coordinator.ts"), "--tools", "task,wait,write,omni_transcript", "--models", "coord/blocked,omnigent/helium:low",
], cwd);
const results = messages.filter(m => m.role === "toolResult");
const entries = (name: string) => results.filter(r => r.toolName === name).map(m => m.content.map(b => b.type === "text" ? b.text : "").join("\n"));
const review = entries("wait").find(t => t.includes("blocked on native approval"));
assert.ok(review, text);
assert.match(review, /Reviewer blocked on native approval: 1 \.git metadata read · http:\/\/127\.0\.0\.1:6767\/c\/[a-f0-9]{32}/);
assert.ok(!review.includes(marker));
assert.ok(messages.some(m => "customType" in m && m.customType === "omni-approval"));
assert.match(entries("write")[0], /Not delivered/);
assert.match(entries("omni_transcript")[0], /Reviewer · approval required:/);
assert.match(text, /Reviewer · completed/);
assert.doesNotMatch(text, /approval required:/);
const records = trace();
assert.equal(records.filter(r => r.event === "approval").length, 1);
assert.equal(records.filter(r => r.event === "approval-cleared").length, 1);
assert.equal(records.filter(r => r.event === "session").length, 1);
await control(cwd, "cleanup", AbortSignal.timeout(10_000));
console.log("PASS live OMP wait woke on one safe review notice; blocked write, test-only decline, same worker completed");
