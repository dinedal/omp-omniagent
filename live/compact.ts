import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { dir, env, fixture, flags, root, trace } from "./omp";
import { control } from "../src/jobs";

// Load the package into an unrelated workspace; summary requests must not take over the parent cursor.
const profile = env.PI_CODING_AGENT_DIR;
const token = randomUUID().slice(0, 8);
const { cwd } = fixture({ "sample.ts": `export const revision = "${token}";\n` });
mkdirSync(profile);
writeFileSync(join(profile, "config.yml"), "compaction:\n  methodOrder: [soft]\n  keepRecentTokens: 10\n");
const target = process.argv[2] === "agy" ? "helium" : "haiku";
const args = [...flags, "--cwd", cwd, "--tools", "read", "--model", `omnigent/${target}`];
// The SDK's compact() has a fixed 30s request timeout. OMP can run several
// cold native summaries in sequence, so wait for the real RPC response frame.
const child = spawn("omp", ["--mode", "rpc", ...args], { cwd: root, env, stdio: ["pipe", "pipe", "inherit"], timeout: 300_000 });
const closed = once(child, "close");
const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function request(type: string, fields = {}) {
	const id = randomUUID();
	child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
	for (;;) {
		const line = await frames.next();
		if (line.done) throw new Error(`OMP exited before ${type} finished`);
		const frame = JSON.parse(line.value);
		if (frame.id !== id) continue;
		if (frame.type === "response") {
			assert.ok(frame.success, frame.error);
			if (type !== "prompt") return frame.data;
		}
		if (frame.type === "prompt_result") {
			assert.equal(frame.status, "completed", frame.error?.message);
			return;
		}
	}
}
async function prompt(message: string) {
	await request("prompt", { message });
	return (await request("get_last_assistant_text")).text as string;
}
console.log(`Live compaction: ${dir}`);
try {
	await request("set_auto_retry", { enabled: false });
	const session = (await request("get_state")).sessionId;
	const first = await prompt("Read sample.ts using your native file viewer. What is the exact revision string? Preserve it for the next coding task. No edits.");
	assert.ok(first.includes(token), first);
	assert.match(await prompt("Without tools, report the TypeScript type of that revision."), /string/i);
	const result = await request("compact", { customInstructions: "Preserve the exact revision string and the filename in the handoff." });
	assert.ok(result.summary.includes(token), result.summary);
	assert.ok(result.shortSummary?.trim(), "Expected OMP's separate display summary");
	assert.ok((await request("get_entries")).entries.some((e: { type: string }) => e.type === "compaction"));
	assert.ok((await prompt("What was the original revision string? Echo it verbatim without using tools.")).includes(token));
	const rows = trace();
	const summaries = rows.filter(row => row.session.startsWith(`${session}:compact:`));
	assert.ok(summaries.some(row => row.event === "completed"));
	assert.ok(!summaries.some(row => row.event === "tool"));
	const sessions = rows.filter(r => r.event === "session").map(r => new URL(r.detail).pathname);
	assert.equal(new Set(rows.filter(r => r.session === session && r.event === "session").map(r => new URL(r.detail).pathname)).size, 1);
	assert.ok(new Set(sessions).size > 1);
	const status = await control(cwd, "status", AbortSignal.timeout(5000));
	assert.equal(status.match(/ · idle · /g)?.length, 1);
	for (const row of summaries.filter(r => r.event === "worktree")) assert.ok(!status.includes(row.detail.split(" ")[0]));
	console.log("PASS external workspace, OMP /compact summary, isolated native sessions and post-compact recall");
} finally { child.stdin.end(); await closed; }
