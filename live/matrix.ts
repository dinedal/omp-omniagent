import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import type { Tool } from "@oh-my-pi/pi-ai";
import { Steps, streamStep } from "../src/steps";
import { bridge, type Result } from "../src/bridge";

// Probe every host tool name via the production bridge in a real OMP session.
async function exercise(url: string, active: Tool[]) {
	let seq = 0;
	async function rpc(method: string, params: object = {}) {
		const reply = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) });
		const message = await reply.json();
		if (!reply.ok || message.error) throw new Error(`MCP error ${reply.status}`);
		return message.result;
	}
	const send = (name: string, args: object = {}): Promise<Result> => rpc("tools/call", { name, arguments: args });
	const allowed = ["write", "wait", "yield", "todo"].filter(name => active.some(t => t.name === name));
	const { tools } = await rpc("tools/list");
	assert.deepEqual(tools.map((t: Tool) => t.name).sort(), ["brief", "inbox", "describe", ...allowed].sort());
	const denied = new Set([...BUILTIN_TOOL_NAMES, ...HIDDEN_TOOL_NAMES, ...active.map(t => t.name)].filter(name => !allowed.includes(name)));
	for (const name of denied) {
		assert.equal((await send(name)).isError, true, name);
		assert.equal((await send("invoke", { name, args_json: "{}" })).isError, true, name);
	}
	for (const path of ["sample.ts", "../overwrite", "agent://Main/model", "agent://all", "ssh://private", "local://a.md"]) {
		assert.equal((await send("write", { path, content: "test" })).isError, true, path);
	}
	assert.ok(allowed.includes("wait"));
	assert.equal((await send("wait")).isError, false);
	if (allowed.includes("todo")) {
		assert.equal((await send("todo", { op: "init", items: ["Check isolation"] })).isError, false);
		assert.equal((await send("todo", { op: "done", task: "Check isolation" })).isError, false);
	}
	return JSON.stringify({ allowed, denied: denied.size });
}

export default function matrix(pi: ExtensionAPI) {
	const steps = new Steps();
	let tools: Tool[] = [];
	let started = false;
	pi.registerProvider("local-matrix", {
		api: "local-matrix", baseUrl: "http://127.0.0.1", apiKey: "local-protocol",
		models: [{ id: "verify", name: "Local conformance run", reasoning: false, input: ["text"],
			contextWindow: 128_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model, context, options = {}) {
			return streamStep(model, options.signal, async () => {
				tools = context.tools ?? [];
				if (started) steps.continue(context);
				else {
					started = true;
					const endpoint = bridge({ tools: () => tools, inbox: () => steps.inbox(), brief: () => steps.inbox(),
						send: (name, args, signal) => steps.request(name, args, signal) });
					void exercise(endpoint.url, tools).then(text => steps.end({ text }), error => steps.end(error)).finally(endpoint.close);
				}
				return steps.next();
			});
		},
	});
}

if (import.meta.main) {
	const cwd = mkdtempSync(join(tmpdir(), "omp-matrix-"));
	try {
		const child = Bun.spawn(["omp", "--offline", "--no-title", "--no-extensions", "--no-judge", "--no-context-files", "--no-prewalk",
			"-e", import.meta.path, "--session-dir", join(cwd, "sessions"), "--model", "local-matrix/verify", "--max-time", "45", "-p", "Check tool scopes"],
			{ env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent") }, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		assert.equal(code, 0, `${error.slice(-1200)} ${output.slice(-1000)}`);
		console.log("PASS real OMP tool matrix", JSON.parse(output));
	} finally { rmSync(cwd, { recursive: true, force: true }); }
}
