import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Message, ToolCall } from "@oh-my-pi/pi-ai";
import { streamStep } from "../src/steps";

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
	return { type: "toolCall", id: randomUUID(), name, arguments: args };
}

function text(m: Message) {
	return typeof m.content === "string" ? m.content : m.content.map(b => b.type === "text" ? b.text : "").join("\n");
}

// Trigger a read when the first real native session connects, before wait
// delivers the batch. Watching avoids a sleep that depends on CLI startup time.
async function firstSession() {
	const path = process.env.OMP_OMNIGENT_TRACE!;
	const ready = () => existsSync(path) && readFileSync(path, "utf8").includes('"event":"session"');
	const events = watch(dirname(path), { signal: AbortSignal.timeout(75_000) });
	try {
		if (!ready()) for await (const event of events) if (event.filename === basename(path) && ready()) return;
	} finally { await events.return?.(undefined); }
}

// Test-only coordinator. Runs the host's real task and wait tools, with no model calls for planning or titles.
export default function coordinator(pi: ExtensionAPI) {
	pi.registerProvider("coord", {
		api: "coord-workflow", baseUrl: "http://127.0.0.1", apiKey: "local-workflow",
		models: ["handoff", "wake", "batch", "image"].map(id => ({ id, name: `Local ${id} protocol`, reasoning: false, input: ["text"],
			contextWindow: 128_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
		streamSimple(model, context, options = {}) {
			return streamStep(model, options.signal, async () => {
				if (model.id === "image" && !options.oneOff) {
					const last = context.messages.findLast(m => m.role === "toolResult");
					return last ? { text: text(last) } : call("omni_image", { action: "build" });
				}
				if (options.oneOff || !context.tools?.some(t => t.name === "task")) return { text: "Check inter-agent handoff" };
				const results = context.messages.filter(m => m.role === "toolResult");
				if (model.id === "batch") {
					const reopen = context.messages.findLastIndex(m => m.role === "user" && text(m).includes("Inspect retained activity"));
					if (reopen !== -1) {
						const answer = context.messages.slice(reopen).find(m => m.role === "toolResult" && m.toolName === "omni_transcript");
						return answer ? { text: text(answer) } : call("omni_transcript", { agent: "Right" });
					}
					if (!results.length) {
						const request = context.messages.map(text).join("\n").match(/batch (helium|haiku) ([a-f0-9]{8})/);
						if (!request) throw new Error("Run live/delegate.ts");
						const [, second, marker] = request;
						return call("task", {
							context: "Integration gate test. Both files are checked together. Make one native file edit; no commands, no delegation.",
							tasks: ["Left", "Right"].map((name, i) => ({
								name, agent: `omni-${i === 0 ? "helium" : second}`, solutionSpace: "One file with fixed contents.",
								task: `Use your native file editor to create ${name}.txt containing only ${marker}-${name}. Do not change other files. Report the filename.`,
							})), wake: "all",
						});
					}
					const last = results.at(-1)!;
					if (last.isError) throw new Error(text(last));
					if (last.toolName === "task") {
						await firstSession();
						return call("omni_transcript");
					}
					const reads = results.filter(m => m.toolName === "omni_transcript").length;
					if ((last.toolName === "omni_transcript" && reads === 1) || /## Still Running/.test(text(last))) return call("wait");
					if (reads < 3) return call("omni_transcript", { agent: reads === 1 ? "Left" : "Right" });
					return { text: text(last) };
				}
				if (model.id === "wake") {
					const request = context.messages.map(text).join("\n").match(/test idle (helium|haiku) worker: ([0-9a-f]{8})/);
					if (!request) throw new Error("Run live/wake.ts");
					const [, first, tag] = request;
					const next = first === "helium" ? "neon" : "sonnet";
					const last = results.at(-1);
					if (!last) return call("task", {
						context: "Verify OMP worker continuity across follow-ups. Keep answers short.",
						tasks: [{ name: "Writer", agent: `omni-${first}:medium`, solutionSpace: "One read, remember a tag",
							task: `Use your native file reader to get the exact npm name from package.json. Remember tag ${tag}. Return FIRST followed by the name and tag.` }],
					});
					if (last.isError || last.toolName === "wait" && /— (failed|cancelled)/.test(text(last))) {
						throw new Error(`${last.toolName}: ${text(last)}`);
					}
					const count = (name: string) => results.filter(m => m.toolName === name).length;
					const send = (content: string, field = "") => call("write", { path: `agent://Writer${field}`, content });
					const inspect = () => call("omni_transcript", { agent: "Writer" });
					if (last.toolName === "task") {
						await firstSession();
						return send("low", "/effort");
					}
					if (last.toolName === "write") return count("write") % 2 ? inspect() : call("wait");
					if (last.toolName === "wait") return /## Still Running|No reply within/.test(text(last)) ? call("wait") :
						call("read", { path: "history://Writer?detail=full" });
					if (last.toolName === "omni_transcript") {
						if (count("write") === 1) return call("wait");
						if (count("write") === 3) return send("Model-switch check: without tools, return THIRD followed by the original package name and tag.");
						return { text: "Verified worker continuity" };
					}
					switch (count("read")) {
						case 1: return send("Handoff check: without tools, return SECOND followed by the previous package name and tag.");
						case 2: return send(`${first === "haiku" ? "omnigent/" : ""}${next}:low`, "/model");
						default: return inspect();
					}
				}
				if (results.length === 0) {
					const nonce = context.messages.map(text).join("\n").match(/handoff protocol: ([a-f0-9]{8})/)?.[1];
					if (!nonce) throw new Error("Run live/handoff.ts");
					return call("task", {
						context: "Test direct IRC with omp__write(path,content), omp__inbox and omp__wait. No files or commands. On mail notification, call omp__inbox immediately.",
						wake: "all",
						tasks: [
							{ agent: "omni-helium", name: "Author", solutionSpace: "One file, fixed content", task:
								`Send READY ${nonce} via omp__write to agent://Reviewer. Call omp__wait for an ACK; ignore QUERY and wait again if needed. Report the exact ACK you received.` },
							{ agent: "omni-haiku", name: "Reviewer", solutionSpace: "One file, one value", task:
								"Send QUERY via omp__write to agent://Author, then use omp__wait until Author sends READY (if wait expires, wait again). Send ACK followed by the eight-character value from that message via omp__write to agent://Author. Report what you sent." },
						],
					});
				}
				const last = results.at(-1)!;
				if (last.isError) throw new Error(text(last));
				const output = text(last);
				if (last.toolName === "task" && !/Spawned /i.test(output)) throw new Error(output);
				if (last.toolName === "task" || /## Still Running/.test(output)) return call("wait");
				if (last.toolName === "wait") return call("read", { path: "agent://Author" });
				if (results.filter(m => m.toolName === "read").length === 1) return call("read", { path: "agent://Reviewer" });
				return { text: results.filter(m => m.toolName === "read").map(text).join("\n") };
			});
		},
	});
}
