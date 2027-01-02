import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Message, ToolCall } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { streamStep } from "../src/steps";
import { Store } from "../src/store";

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
	return { type: "toolCall", id: randomUUID(), name, arguments: args };
}

function shell(action: string) {
	return call("bash", { i: "Checking integration target", command: `omni_target --action ${action}` });
}

function text(m: Message) {
	return typeof m.content === "string" ? m.content : m.content.map(b => b.type === "text" ? b.text : "").join("\n");
}

interface AuthorIdentity { session: string; id: string; external: string }

// Capture both identities before IRC: a stable dashboard alone doesn't prove
// that the second native turn used the original Claude conversation.
function author(name: string): AuthorIdentity {
	const session = AgentRegistry.global().get(name)?.session?.sessionManager.getSessionId();
	assert.ok(session, `Missing live ${name} session`);
	const record = new Store(realpathSync(process.cwd()), session).load();
	assert.ok(record?.last?.external && !record.pending, `${name} did not finish a native turn`);
	return { session, id: record.binding.id, external: record.last.external };
}

export default function coordinator(pi: ExtensionAPI) {
	let haiku: AuthorIdentity, helium: AuthorIdentity;
	pi.registerProvider("coord", {
		api: "coord-workflow", baseUrl: "http://127.0.0.1", apiKey: "local-workflow",
		models: [{ id: "target", name: "Local target protocol", reasoning: false, input: ["text"],
			contextWindow: 128_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model, context, options = {}) {
			return streamStep(model, options.signal, async () => {
				if (options.oneOff || !context.tools?.some(t => t.name === "task")) return { text: "Check integration target" };
				const start = context.messages.findLastIndex(m => m.role === "user" && text(m).includes("Target smoke: "));
				const request = start >= 0 && text(context.messages[start]).match(/Target smoke: (create|status|dispatch)(?: ([a-f0-9]{40}) ([a-f0-9]{8}))?/);
				assert.ok(request, "Run live/target.ts");
				// Children re-register the provider. Use the fixture's fixed token,
				// never a random value tied to one provider registration.
				const [, action, base, suffix] = request;
				const results = context.messages.slice(start).filter(m => m.role === "toolResult");
				const last = results.at(-1);
				if (!last) return shell(action === "dispatch" ? "status" : action);
				const output = text(last);
				if (last.isError || last.toolName === "wait" && /— (failed|cancelled)/.test(output)) throw new Error(`${last.toolName}: ${output}`);
				if (action !== "dispatch") return { text: output.split("\n")[0] };
				const target = JSON.parse(text(results[0]).split("\n")[0]);
				assert.equal(target.active, true, "Reopening the coordinator lost its target");
				assert.equal(target.baseSha, base);
				if (results.length === 1) return shell(`create --baseSha ${base}`);
				if (results.length === 2) {
					const again = JSON.parse(output.split("\n")[0]);
					assert.ok(again.active && again.path === target.path && again.baseSha === base, output);
					return call("task", {
						context: "Use only the native reader and editor. No commands or delegation. Edit only your output file, end it with one newline, and report just its filename.",
						tasks: [
							{ name: "Haiku", agent: "omni-haiku:low", solutionSpace: "Copy one token.",
								task: "Read tracked.txt. Create haiku.txt with exactly the same one-line contents." },
							{ name: "Helium", agent: "omni-helium:low", solutionSpace: "Write one tagged token.",
								task: `Read added.txt. Create helium.txt with its token followed immediately by -${suffix} on the same line.` },
						], wake: "all",
					});
				}
				if (last.toolName === "task") assert.match(output, /Integration target/);
				if (last.toolName === "task" || last.toolName === "write" ||
					last.toolName === "wait" && /## Still Running|No reply within/.test(output)) return call("wait");
				if (last.toolName === "wait") {
					if (!results.some(r => r.toolName === "write")) {
						for (const name of ["haiku.txt", "helium.txt"]) assert.ok(existsSync(join(target.path, name)), `${name} missing at first return: ${output}`);
						haiku = author("Haiku");
						helium = author("Helium");
						return call("write", { path: "agent://Haiku", content: "Correction: read helium.txt now. Create corrected.txt as a byte-for-byte copy of helium.txt, including its final newline. Use only your native reader and editor. No other edits. Report only the filename." });
					}
					assert.deepEqual(author("Haiku"), haiku, "IRC replaced the Haiku conversation");
					assert.ok(existsSync(join(target.path, "corrected.txt")), output);
					if (results.filter(r => r.toolName === "write").length === 1) {
						return call("write", { path: "agent://Helium", content: "Correction: read haiku.txt now. Create final.txt as a byte-for-byte copy of haiku.txt, with its final newline. Use only your native reader and editor. No other edits. Report only the filename." });
					}
					assert.deepEqual(author("Helium"), helium, "IRC replaced the Helium conversation");
					assert.ok(existsSync(join(target.path, "final.txt")), output);
					return shell("clear");
				}
				assert.equal(last.toolName, "bash");
				assert.equal(JSON.parse(output.split("\n")[0]).active, false, output);
				if (results.at(-2)?.toolName === "wait") return shell("status");
				return { text: JSON.stringify({ path: target.path }) };
			});
		},
	});
}
