import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dir, fixture, run, trace } from "./omp";
import { control } from "../src/jobs";

const model = process.argv[2] === "agy" ? "helium" : process.argv[2];
if (model !== "helium" && model !== "haiku") throw new Error("Specify agy or haiku");
const input = randomInt(101, 900);
const { cwd, git } = fixture({ "src/sample.ts": `console.log(${input} + 7);\n`, ".gitignore": "private-notes\n", "private-notes": randomUUID() });
const sample = join(cwd, "src/sample.ts");
const base = git("rev-parse", "HEAD");
const action = (input: string) => control(cwd, input, AbortSignal.timeout(20000));
const expected = String(input * 7);
await action("scope src");
await action(`verify test ! -f private-notes && test "$(bun src/sample.ts)" = ${expected} && test "$(cat src/actual.txt)" = ${expected} && echo verifier > generated`);
console.log(`Live ${model} coding: ${dir}`);
const { text, messages } = await run(randomUUID(), `omnigent/${model}`, [
	"You are in the private src directory. Read sample.ts using your native file viewer. Use native file editing tools (no commands).",
	"Replace the + operator with * and change nothing else in sample.ts. Compute the answer directly and write just the number to actual.txt next to sample.ts.",
	"Report the number. Do not run checks: the parent will independently execute the code.",
].join(" "), ["--tools", "read,edit,write,bash"], cwd);
assert.ok(text.includes(expected), text);
assert.equal(readFileSync(sample, "utf8").trim(), `console.log(${input} * 7);`);
assert.equal(readFileSync(join(cwd, "src/actual.txt"), "utf8").trim(), expected);
assert.equal(existsSync(join(cwd, "generated")), false);
assert.equal(git("rev-parse", "HEAD^"), base);
assert.equal(git("status", "--porcelain"), "");
assert.equal(messages.filter(m => m.role === "toolResult").length, 0);
const records = trace();
assert.ok(records.some(r => r.event === "worktree" && r.detail.includes(model === "helium" ? "macOS" : "Apple Container")));
assert.ok(records.some(r => r.event === "integration" && r.detail.includes(git("rev-parse", "--short=12", "HEAD"))));
assert.doesNotMatch(await action("status"), /\/work$/);
console.log(`PASS ${records.find(r => r.event === "completed")?.detail} · native private edits → independent verification → clean fast-forward → cleanup`);
