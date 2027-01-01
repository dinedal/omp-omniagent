import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkContainer, connectGuest, guest, stopContainer, verifyInContainer } from "../src/container";
import { inGuest, localHost, snapshot, dashboard } from "../src/api";
import { launch } from "../src/native";
import { catalogFor, routeFor, select } from "../src/models";
import { listClaude } from "../src/pickers";
import { requireClaudePin } from "../src/quota";
import { control, beginJob, finishJob } from "../src/jobs";
import { fixture, dir as fixtureDir } from "./omp";
import { bridge } from "../src/bridge";

const catalog = catalogFor([], await listClaude());
const dir = mkdtempSync(join(realpathSync(tmpdir()), "omp-apple-test-"));
const id = randomUUID().replaceAll("-", "").slice(0, 16);
const signal = AbortSignal.timeout(150_000);
const work = join(dir, "work");
const marker = randomUUID();
const brief = () => ({ content: [{ type: "text" as const, text: marker }], isError: false });
const relay = bridge({ tools: () => [], brief, inbox: brief, send: async () => { throw new Error("Unexpected OMP tool"); } });
const job = { id, dir, repo: { scope: "allowed" } };
mkdirSync(join(work, "allowed"), { recursive: true });
mkdirSync(join(dir, "attachments"));
for (const file of ["sentinel", "work/input", "attachments/photo"]) writeFileSync(join(dir, file), "before");
try {
	delete process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	const profile = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = dir;
	try { await assert.rejects(checkContainer(signal), /default Mac Claude Code subscription/); }
	finally {
		if (profile === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = profile;
	}
	const omni = Bun.which("omni") ?? Bun.which("omnigent");
	assert.ok(omni, "Missing Omnigent CLI");
	execFileSync(join(dirname(realpathSync(omni)), "python"), ["-I", join(import.meta.dir, "auth.py")], { stdio: "inherit" });
	await checkContainer(signal);
	console.log("PASS wrong profile refused; current Mac subscription available without a private token file");
	for (const boot of ["cold", "restart"]) {
		const vm = await connectGuest(job, relay.url, signal);
		try {
			const result = await guest(id, ["sh", "-ec", `
				[ "$(id -u)" = "$1" ]; [ "$1" != 0 ]; grep -q '^CapEff:.*0000000000000000$' /proc/self/status
				[ ! -e "$2/sentinel" ] && [ ! -d "$3" ] || exit 3
				[ "$(cat /workspace/input)" = before ] && [ "$(cat /attachments/photo)" = before ] || exit 4
				uv venv --offline --quiet "/tmp/uv-$$"
				test "$("/tmp/uv-$$/bin/python" -c 'import sys; print(sys.prefix)')" = "/tmp/uv-$$"
				uvx --version >/dev/null
				if touch /workspace/wrong || echo broken >/attachments/photo; then exit 5; fi
				printf isolated >/workspace/allowed/output
				curl -fsS --max-time 10 https://pypi.org/ -o /dev/null
				router=$(awk '/^nameserver / {print $2; exit}' /etc/resolv.conf)
				if curl --connect-timeout 1 -s "http://$router:6767/v1/hosts"; then exit 6; fi
				curl -fsS -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"brief"}}' "$4" | jq -er .result.content[0].text`, "sh", String(process.getuid?.()), dir, process.env.HOME!, relay.url], signal);
			assert.equal(result.stdout.trim(), marker);
			assert.equal(readFileSync(join(work, "allowed/output"), "utf8"), "isolated");
			assert.equal(readFileSync(join(dir, "attachments/photo"), "utf8"), "before");
			console.log(`PASS ${boot}: non-root, path restrictions, MCP return channel, HTTPS, Mac port denied`);
			if (boot === "restart") {
				await vm.start();
				await inGuest(vm, async () => {
					const host = await localHost(signal);
					const route = await routeFor(select(catalog.get("haiku"), "low", { windows: [] }), host, signal);
					await launch({ host, route, workspace: vm.workspace, url: relay.url }, signal);
					await guest(id, ["sh", "-ec", `timeout 25 sh -c 'until pgrep -x claude >/dev/null; do sleep .25; done'
						pid=$(pgrep -o -x claude)
						test ! -e "$HOME/.claude/.credentials.json"
						tr '\\000' '\\n' <"/proc/$pid/environ" | grep -Eq '^CLAUDE_CODE_OAUTH_TOKEN=oa_cred_[a-zA-Z0-9_-]+$'
						tr '\\000' '\\n' <"/proc/$pid/environ" | grep -qx 'HTTPS_PROXY=http://127.0.0.1:6768'
						test "$(curl -s --max-time 5 --proxy http://127.0.0.1:6768 -w '%{http_connect}' https://pypi.org/ -o /dev/null)" = 403
						curl -fsS --max-time 10 https://pypi.org/ -o /dev/null`], signal);
					console.log("PASS native Haiku has only a per-boot handle; relay rejects unrelated traffic; guest internet available");
					// Inspect the actual Claude composer, not just the requested
					// argv: policy or model availability can force manual mode.
					const mode = await guest(id, ["python", "-c", `
from time import monotonic, sleep
from omnigent.harnesses.claude_native.bridge import bridge_dir_for_conversation_id, read_permission_mode
root = bridge_dir_for_conversation_id("fixture").parent
deadline = monotonic() + 20
while monotonic() < deadline:
    for path in root.glob("*/tmux.json"):
        mode = read_permission_mode(path.parent)
        if mode:
            print(mode)
            raise SystemExit
    sleep(0.25)
raise RuntimeError("Claude never rendered its permission mode")`], signal);
					assert.equal(mode.stdout.trim(), "auto");
					console.log("PASS Claude Code shows Auto Mode in its live terminal without a mode prompt");
					for (const [profile, model] of [
						["opus55", "claude-opus-5-5"], ["opus56", "claude-opus-5-6"], ["fable", "claude-fable-5-2"],
					]) {
						const pin = await routeFor(select(catalog.get(profile), undefined, { windows: [] }), host, signal);
						const worker = await launch({ host, route: pin, workspace: vm.workspace, url: relay.url }, signal);
						const state = await snapshot(worker.id, signal);
						assert.equal(state.model_override, model);
						assert.equal(state.reasoning_effort, "medium");
						await requireClaudePin(id, worker.id, model, signal);
						console.log(`PASS ${profile}: live Claude composer confirmed ${model} · no prompt sent`);
					}
				});
			} else {
				await guest(id, ["bash", "-eo", "pipefail", "-c", `
					test -r "$HOME/.claude/skills/reverse-engineer-anything/references/connection-and-recovery.md"
					rea doctor --provider ghidra --provider kuna --provider jadx --json | jq -e '.healthy'
					rea inspect-apktool-client --json | jq -e '.normalized_result.client.apktool_version | test("^[0-9]")'
					printf '(module (func (export "answer") (result i32) i32.const 42))' | wat2wasm - -o /tmp/example.wasm
					rea inspect-wasm-artifact /tmp/example.wasm --json | jq -e 'any(..|strings; contains("i32.const 42"))'
					ilspycmd --version | grep 'ICSharpCode.Decompiler'
					jadx --version`], signal);
				console.log("PASS local REA skill, native and Android providers, ILSpy and offline WebAssembly disassembly");
				await guest(id, ["omni", "start", "--no-open", "--non-interactive", "--server", ""], signal);
				await inGuest(vm, async () => {
					const host = await localHost(signal);
					// No login and no prompt. Exercise the real guest catalog, launcher,
					// metadata and CLI startup, not the operator's Mac Omnigent host.
					const route = await routeFor(select(catalog.get("haiku"), "low", { windows: [] }), host, signal);
					const binding = await launch({ host, route, workspace: vm.workspace, url: relay.url }, signal);
					const state = await snapshot(binding.id, signal);
					assert.equal(state.host_id, host);
					assert.equal(state.harness, "claude-native");
					assert.equal(state.workspace, "/workspace/allowed");
					assert.equal(state.model_override, route.model);
					assert.equal(state.reasoning_effort, "low");
					assert.equal(new URL(dashboard(binding.id)).port, String(vm.port));
					const { stdout } = await guest(id, ["sh", "-ec", `timeout 20 sh -c 'until pgrep -x claude >/dev/null; do sleep .2; done'
						pid=$(pgrep -o -x claude)
						test "$(readlink /proc/$pid/cwd)" = /workspace/allowed
						test "$(cat /proc/$pid/root/attachments/photo)" = before
						test "$(cat /proc/$pid/root/workspace/input)" = before
						claude auth status --json | jq -er '.loggedIn == false'
						kill -0 "$pid"`], signal);
					assert.equal(stdout.trim(), "true");
					const started = await snapshot(binding.id, signal);
					assert.ok(started.runner_online && started.status !== "failed");
					console.log(`PASS real guest Omnigent and ${route.model} CLI · login absent · no prompt sent`);
				});
				const ended = once(vm.ended, "abort", { signal });
				vm.close();
				await ended;
				// On restart, /run can still contain the old config and public
				// key while boot rotates the private host key.
				const exec = ["/usr/local/bin/container", "exec", `omp-claude-${id}`, "sh", "-ec"];
				execFileSync(exec[0], [...exec.slice(1), "mv /run/hostkey /run/test-rotating-key"]);
				const rotation = Bun.spawn([...exec, "sleep 1; mv /run/test-rotating-key /run/hostkey"], { signal });
				const resumed = await connectGuest(job, relay.url, signal);
				try {
					assert.equal(await rotation.exited, 0);
					const recovered = await inGuest(resumed, () => localHost(signal));
					assert.equal(resumed.hostname, vm.hostname);
					assert.ok(recovered);
					console.log("PASS reconnect waited for a usable SSH host key and reused the coordination port");
				} finally { resumed.close(); }
			}
		} finally { vm.close(); }
		await stopContainer(id);
	}
	const side = { ...job, id: randomUUID().replaceAll("-", "").slice(0, 16) };
	try {
		const vm = await connectGuest(side, relay.url, signal, true);
		try {
			await guest(side.id, ["sh", "-ec", `test "$(cat /workspace/allowed/output)" = isolated
				if touch /workspace/allowed/side || touch /workspace/outside; then exit 1; fi`], signal);
			console.log("PASS read-only side session cannot write even inside the configured scope");
		} finally { vm.close(); }
	} finally { await stopContainer(side.id, true); }
	await verifyInContainer(work, "[ $(id -u) != 0 ] && [ ! -e /home/worker/.claude ] && [ ! -e /run/omni.pub ] && [ -z \"${CLAUDE_CODE_OAUTH_TOKEN:-}\" ] && bun --version && claude --version && uv run --offline --no-project python -c 'print(\"checked\", end=\"\")' >result", signal);
	assert.equal(readFileSync(join(work, "result"), "utf8"), "checked");
	await assert.rejects(verifyInContainer(work, "exit 17", signal));
	console.log("PASS separate credential-free verifier, nonzero exit propagated");
	const { cwd, git } = fixture({ "src/code": "before\n" });
	const action = (command: string) => control(cwd, command, signal);
	await action("scope src");
	await action("verify grep -qx approved src/code && test ! -e /run/omni.pub && test -z \"$CLAUDE_CODE_OAUTH_TOKEN\" && test \"$(uname)\" = Linux");
	const task = await beginJob(cwd, "sandbox-check", "claude-native");
	try {
		const vm = await connectGuest(task.job, relay.url, signal);
		try {
			await guest(task.job.id, ["sh", "-ec", "echo approved >/workspace/src/code; ! touch /workspace/forbidden"], signal);
			assert.equal(readFileSync(join(cwd, "src/code"), "utf8"), "before\n");
		} finally { vm.close(); await stopContainer(task.job.id); }
		assert.match((await finishJob(task.job, signal))!, /Merged/);
		assert.equal(readFileSync(join(cwd, "src/code"), "utf8"), "approved\n");
		assert.equal(git("status", "--porcelain"), "");
		console.log("PASS genuine Apple worker mount → stopped VM → second Linux verification VM → clean merge");
	} finally { await stopContainer(task.job.id, true); }
} finally {
	relay.close();
	await stopContainer(id, true);
	rmSync(dir, { recursive: true, force: true });
	rmSync(fixtureDir, { recursive: true, force: true });
}
