import { expect, test } from "bun:test";
import { type, type Tool } from "@oh-my-pi/pi-ai";
import { bridge, type Result } from "../src/bridge";

const ok: Result = { content: [{ type: "text", text: "received" }], isError: false };
const write: Tool = { name: "write", description: "Write a path", parameters: type({ path: "string", content: "string" }) };

async function rpc(url: string, method: string, params = {}) {
	const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
	const envelope = await response.json() as { result: Result & { tools: { name: string; inputSchema: unknown }[] }; error?: unknown };
	if (envelope.error) throw new Error(JSON.stringify(envelope.error));
	return envelope.result;
}

test("relay checks the active tool set at call time, even after the CLI cached a schema", async () => {
	let tools = [write, ...["read", "bash", "edit", "task", "eval", "custom", "web_search"].map(name => ({ ...write, name }))];
	const calls: unknown[] = [];
	const endpoint = bridge({ tools: () => tools, brief: () => ok, inbox: () => ok, peer: id => id === "Reviewer", skill: path =>
		({ ...ok, content: [{ type: "text", text: path }] }), send: async (name, args) => { calls.push({ name, args }); return ok; } });
	try {
		const { tools: schemas } = await rpc(endpoint.url, "tools/list");
		expect(schemas.map(t => t.name)).toEqual(["inbox", "brief", "describe", "skill", "write"]);
		const args = { path: "agent://Reviewer", content: "ready" };
		const params = { name: "write", arguments: args };
		expect((await rpc(endpoint.url, "tools/call", params)).isError).toBeFalse();
		expect((await rpc(endpoint.url, "tools/call", { name: "skill", arguments: { path: "skill://catalog" } })).content[0]).toMatchObject({ text: "skill://catalog" });
		for (const path of ["file.txt", "/tmp/mutate", "../outside", "local://x", "agent://peers", "agent://Reviewer/model",
			"agent://123", "agent://Main", "agent://Reviewer?all", "agent://Reviewer/../x", "agent://%52eviewer", "ssh://remote/key"]) {
			expect((await rpc(endpoint.url, "tools/call", { name: "write", arguments: { ...args, path } })).isError).toBeTrue();
		}
		for (const name of ["read", "bash", "task", "eval", "custom", "edit", "invoke"]) {
			expect((await rpc(endpoint.url, "tools/call", { name, arguments: { name: "write", args_json: JSON.stringify(args) } })).isError).toBeTrue();
		}
		for (const bad of [{ ...args, destination: "hidden" }, { ...args, content: "$" + "$SEC4$$" }]) {
			expect((await rpc(endpoint.url, "tools/call", { name: "write", arguments: bad })).isError).toBeTrue();
		}
		for (const active of [[], [write, { ...write }], [{ ...write, customWireName: "write" }]]) {
			tools = active;
			expect((await rpc(endpoint.url, "tools/call", params)).isError).toBeTrue();
		}
		expect(calls).toEqual([{ name: "write", args }]);
	} finally { endpoint.close(); }
});

test("an untrusted host, origin, URL or previously captured endpoint cannot dispatch to a new session", async () => {
	const opts = { tools: () => [write], brief: () => ok, inbox: () => ok, send: async () => ok };
	const a = bridge(opts);
	const b = bridge(opts);
	try {
		const url = new URL(b.url);
		url.pathname = new URL(a.url).pathname;
		expect((await fetch(url)).status).toBe(404);
		expect((await fetch(a.url, { headers: { Origin: "https://example.invalid" } })).status).toBe(404);
		expect((await fetch(a.url, { headers: { Host: "example.invalid" } })).status).toBe(404);
		expect((await fetch(a.url)).status).toBe(405);
		for (const previousUrl of ["https://example.invalid", a.url.replace("127.0.0.1", "0.0.0.0"), `${a.url}?extra`]) {
			expect(() => bridge({ ...opts, previousUrl })).toThrow("Invalid saved");
		}
	} finally { a.close(); b.close(); }
	const resumed = bridge({ ...opts, previousUrl: a.url });
	try {
		expect((await rpc(a.url, "tools/call", { name: "describe", arguments: { name: "write" } })).content[0]).toMatchObject({ text: expect.stringContaining("IRC only") });
	} finally { resumed.close(); }
});
