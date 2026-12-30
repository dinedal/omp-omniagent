import { randomUUID } from "node:crypto";
import { normalizeSchemaForMCP, toolWireSchema, type Tool, type ToolResultMessage } from "@oh-my-pi/pi-ai";

export type Result = Pick<ToolResultMessage, "content" | "isError">;
export interface Endpoint {
	url: string;
	close(): void;
}
interface Options {
	previousUrl?: string;
	tools(): readonly Tool[];
	skill?(path: string): Result;
	peer?(id: string): boolean;
	brief(): Result;
	inbox(): Result;
	send(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Result>;
}

// This capability is reachable from inside the VM. Tool selection is not an
// authorization decision: even a cached tools/list must pass this policy again.
const fields = new Map([
	["wait", []], ["write", ["path", "content"]], ["yield", ["data", "error", "type", "key"]],
	["todo", ["op", "list", "items", "task", "phase"]],
]);
export function coordination(tools: readonly Tool[]) {
	return tools.filter(t => fields.has(t.name) && !t.customWireName && !t.native && !t.customFormat &&
		!tools.some(other => other !== t && (other.name === t.name || other.customWireName === t.name)));
}

const skill = { name: "skill", description: "Read an installed OMP skill (skill://name) or one of its Markdown references.",
	inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };
const helpers = [
	{ name: "inbox", description: "Collect new OMP user steering and peer IRC messages after a mail notice. No file or command output.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false } },
	{ name: "brief", description: "Read this turn's OMP assignment, context and attachments.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false } },
	{ name: "describe", description: "List active OMP tools or get a named tool's full instructions and JSON schema.",
		inputSchema: { type: "object", properties: { name: { type: "string" } }, additionalProperties: false } },
];

// Only these exact MCP names can skip a second Claude-side approval. The
// per-turn allowlist, argument checks and OMP hooks still run on every call.
export const coordinationNames = [...helpers.map(tool => tool.name), skill.name, ...fields.keys()];

function description(tool: Tool) {
	return tool.name === "write" ? "Send IRC only. path must be agent://Name for a member of your current OMP fleet." : tool.description.slice(0, 300);
}

function list(opts: Options) {
	const items: object[] = [...helpers];
	if (opts.skill) items.push(skill);
	for (const tool of coordination(opts.tools())) {
		const schema = toolWireSchema(tool);
		if (schema.type !== "object") continue;
		items.push({ name: tool.name, description: `OMP: ${description(tool)}`, inputSchema: normalizeSchemaForMCP(schema) });
	}
	return items;
}

function text(value: string, isError = false): Result {
	return { content: [{ type: "text", text: value }], isError };
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

async function invoke(opts: Options, params: unknown, signal: AbortSignal): Promise<Result> {
	if (!object(params) || typeof params.name !== "string") return text("Missing tool name", true);
	const args = params.arguments ?? {};
	if (!object(args)) return text("Expected an argument object", true);
	if (params.name === "brief") return opts.brief();
	if (params.name === "inbox") return opts.inbox();
	if (params.name === "skill" && opts.skill && typeof args.path === "string" && Object.keys(args).length === 1) return opts.skill(args.path);
	const tools = coordination(opts.tools());
	if (params.name === "describe" && !args.name) return text(tools.map(tool => tool.name).join(", "));
	const name = params.name === "describe" ? args.name : params.name;
	const tool = tools.find(entry => entry.name === name);
	if (!tool) return text("Tool not active for this OMP worker. Use omp__describe.", true);
	const schema = toolWireSchema(tool);
	if (params.name === "describe") return text(JSON.stringify({ name, description: description(tool), inputSchema: schema }));
	const keys = fields.get(tool.name)!;
	if (Object.keys(args).some(k => !keys.includes(k) && !(k === "i" && Object.hasOwn(schema.properties ?? {}, k))) ||
		/\$\$SEC\d+\$\$|<SEC(?:\s|>)|"(?:__proto__|constructor|prototype)":/i.test(JSON.stringify(args))) {
		return text("Unsupported coordination arguments", true);
	}
	if (tool.name === "write") {
		const dest = typeof args.path === "string" && /^agent:\/\/([A-Za-z][A-Za-z0-9_-]{0,63})$/.exec(args.path);
		if (!dest || /^(all|peers)$/i.test(dest[1]) || !opts.peer?.(dest[1]) || typeof args.content !== "string") {
			return text("Only direct IRC to your OMP fleet is permitted", true);
		}
	}
	return opts.send(tool.name, args, signal);
}

export function bridge(opts: Options): Endpoint {
	const previous = opts.previousUrl;
	const match = previous?.match(/^http:\/\/127\.0\.0\.1:(\d{4,5})\/([\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})$/);
	if (previous !== undefined && (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535)) {
		throw new Error("Invalid saved Omnigent relay address");
	}
	const path = `/${match?.[2] ?? randomUUID()}`;
	const server = Bun.serve({
		hostname: "127.0.0.1", port: match ? Number(match[1]) : 0, idleTimeout: 0, maxRequestBodySize: 4 * 1024 * 1024,
		async fetch(req, server) {
			if (new URL(req.url).pathname !== path || req.headers.has("origin") || req.headers.get("host") !== `127.0.0.1:${server.port}`) {
				return new Response(null, { status: 404 });
			}
			if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
			if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return new Response(null, { status: 415 });
			const msg = await req.json().catch(() => null);
			if (!object(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return new Response(null, { status: 400 });
			if (msg.id === undefined) return new Response(null, { status: 202 });
			const json = { jsonrpc: "2.0", id: msg.id };
			let result: unknown;
			switch (msg.method) {
				case "initialize":
					result = { protocolVersion: object(msg.params) && msg.params.protocolVersion || "2025-03-26",
						capabilities: { tools: {} }, serverInfo: { name: "omp", version: "1" } };
					break;
				case "ping": result = {}; break;
				case "tools/list": result = { tools: list(opts) }; break;
				case "tools/call": result = await invoke(opts, msg.params, req.signal); break;
				default: return Response.json({ ...json, error: { code: -32601, message: "Unknown method" } });
			}
			return Response.json({ ...json, result });
		},
		error: () => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "OMP relay failed" } }),
	});
	server.unref();
	return { url: `http://127.0.0.1:${server.port}${path}`, close: () => { void server.stop(true); } };
}
