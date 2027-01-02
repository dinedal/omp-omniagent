import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { dir, env, fixture, flags, trace } from "./omp";
import { beginJob, finishJob, control } from "../src/jobs";

// Exercise the actual command registration and UI response frames without an inference call.
const { cwd, git } = fixture({ "src/fixture": "initial\n" });
const signal = AbortSignal.timeout(45_000);
await control(cwd, "policy manual", signal);
await control(cwd, "scope src", signal);
const one = await beginJob(cwd, "worker-a", "antigravity-native");
const two = await beginJob(cwd, "worker-b", "antigravity-native");
writeFileSync(join(one.path, "fixture"), "approved\n");
writeFileSync(join(two.path, "fixture"), "drop\n");
await finishJob(one.job, signal);
await finishJob(two.job, signal);
const linked = join(realpathSync(dir), "candidate with spaces");
git("worktree", "add", "--quiet", "--detach", linked, "HEAD");
const commands: [string, RegExp][] = [
	["help", /\/omni resume Name\|work ID[\s\S]*gc --dry-run/], ["status", /Worktrees · manual · src/], [`diff ${one.job.id}`, /\+approved/],
	["gc --dry-run", /dry run · all projects · 0 VM stops · 0 removals · 2 retained/],
	["gc", /completed · all projects · 0 VM stops · 0 removals · 2 retained/],
	["target create", /"active":true.*"path":.*omp-farm\./],
	["target status", /"active":true.*"baseSha":/],
	["target clear", /"active":false/],
	[`target set ${linked}`, /"active":true.*candidate with spaces/],
	["status", /Integration target · .*candidate with spaces/],
	["target clear", /"active":false/],
	["target", /"active":false/],
	["transcript", /No omni-\* workers recorded.*history:\/\//],
	["models", /OMP parent ceiling for new workers: low[\s\S]*omni-agy · Antigravity · Gemini Neon · default low · low\n[\s\S]*omni-claude · Claude Code · Opus 5.6 · default low · low\n[\s\S]*agent:\/\/Writer\/effort/],
	["refresh", /omni-hydrogen · Antigravity · Gemini Hydrogen[\s\S]*omni-sonnet55 · Claude Code · Sonnet 5.5 \(pinned\)/],
	["hydrogen:high", /Selected omnigent\/hydrogen · high for this session/],
	["opus55", /Selected omnigent\/opus55 · medium for this session/],
	["open56:high", /Selected omnigent\/opus56 · high for this session/],
	["fable", /Selected omnigent\/fable · medium for this session/],
	["fable:high", /Selected omnigent\/fable · high for this session/],
	["carbon", /Selected omnigent\/carbon · medium for this session/],
	["carbon:high", /Selected omnigent\/carbon · high for this session/],
	["carbon:medium", /Selected omnigent\/carbon · medium for this session/],
	["models", /OMP parent ceiling for new workers: medium[\s\S]*omni-carbon .*default medium · low, medium\n/],
	["haiku:medium", /Selected omnigent\/haiku · medium for this session/],
	["helium", /Selected omnigent\/helium · low for this session/],
	["image status", /Default Claude image: omp-omnigent-worker:/],
	["image reset", /New Claude work uses omp-omnigent-worker:/],
	["verify grep -qx approved src/fixture", /Saved verify/], [`merge ${one.job.id}`, /after verification/],
	[`discard ${two.job.id}`, /Discarded/], ["cleanup", /Removed 0 completed/], ["scope .", /Saved scope/],
	["policy never", /Saved policy/], ["status", /Worktrees · never · \. · custom checks/], ["verify auto", /Saved verify/],
	["policy verified", /Saved policy/], ["status", /Worktrees · verified · \. · project checks/],
	["doctor", /omp-omniagent [\d.]+[\s\S]*Claude · Apple Container: image ready · Mac Claude Code subscription.*omp-omnigent-worker:.*\(Claude Code\).*omnigent \d.*uv \d/],
];
const child = Bun.spawn(["omp", ...flags, "--mode", "rpc-ui", "--model", "omnigent/helium"], {
	cwd, env: { ...env, TMPDIR: realpathSync(dir) }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
});
const stderr = new Response(child.stderr).text();
let index = 0;
let notified = false;
function next() {
	child.stdin.write(JSON.stringify({ type: "prompt", id: String(index), message: `/omni ${commands[index][0]}` }) + "\n");
	child.stdin.flush();
}
console.log(`Live /omni: ${dir}`);
signal.addEventListener("abort", () => child.kill());
try {
	let buffer = "";
	frames: for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
		buffer += chunk;
		for (;;) {
			const i = buffer.indexOf("\n");
			if (i < 0) break;
			const line = buffer.slice(0, i);
			buffer = buffer.slice(i + 1);
			if (!line.trim()) continue;
			const frame = JSON.parse(line);
			if (frame.type === "ready") next();
			if (frame.type === "response") assert.ok(frame.success, frame.error);
			if (frame.type === "extension_ui_request" && frame.method === "notify") {
				assert.match(frame.message, commands[index][1], `${commands[index][0]}: ${frame.message}`);
				notified = true;
			}
			// A notification can precede even the command acknowledgement.
			if (frame.type === "prompt_result" && frame.id === String(index)) {
				assert.equal(frame.status, "completed", frame.error?.message);
				assert.ok(notified, `No notification for ${commands[index][0]}`);
				notified = false;
				if (++index === commands.length) break frames;
				next();
			}
		}
	}
} finally { child.stdin.end(); await child.exited; }
assert.equal(index, commands.length, `Stopped at ${commands[index]?.[0]}: ${(await stderr).slice(-400)}`);
assert.ok(trace().some(row => row.event === "gc" && row.detail.includes("completed")), "Missing automatic startup pass");
assert.equal(readFileSync(join(cwd, "src/fixture"), "utf8"), "approved\n");
assert.equal(git("status", "--porcelain"), "");
assert.ok(!existsSync(one.path) && !existsSync(two.path));
assert.ok(existsSync(linked));
rmSync(dir, { recursive: true, force: true });
console.log(`PASS automatic startup GC and ${index} /omni UI commands · global preview/apply, diff, verify, merge, discard, cleanup, scope, policies and versioned doctor`);
