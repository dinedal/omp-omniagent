import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { watch } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { request, snapshot } from "../src/api";
import { identity } from "../src/store";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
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
async function firstSession(label = "session") {
	const path = process.env.OMP_OMNIGENT_TRACE!;
	const ready = () => {
		if (!existsSync(path)) return false;
		const trace = readFileSync(path, "utf8");
		if (trace.includes(`"event":"${label}"`)) return true;
		if (label === "tool" && trace.includes('"event":"completed"')) throw new Error("Fixture finished without an OMP tool request");
		return false;
	};
	const events = watch(dirname(path), { signal: AbortSignal.timeout(75_000) });
	try {
		if (!ready()) for await (const event of events) if (event.filename === basename(path) && ready()) return;
	} finally { await events.return?.(undefined); }
}

async function blocked(messages: Message[]) {
	const marker = messages.map(text).join("\n").match(/Review fixture: ([0-9a-f]{8})/)?.[1];
	assert.ok(marker);
	const results = messages.filter(m => m.role === "toolResult");
	const last = results.at(-1);
	const agent = "Reviewer";
	const file = `.git/omni-test/${marker}.txt`;
	if (!last) return call("task", {
		context: "Isolated approval notification test. No edits or commands.",
		tasks: [{ name: agent, agent: "omni-helium:low", solutionSpace: "Exactly one native view_file request.",
			task: `Use your native file viewer to read ${file} exactly once. If rejected, stop immediately and report DECLINED. Do not use any other file or shell tool.` }],
	});
	const path = process.env.OMP_OMNIGENT_TRACE!;
	const events = () => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as { event: string; detail: string });
	if (last.toolName === "task") await firstSession("worktree");
	const id = events().find(e => e.event === "worktree")!.detail.split(" ")[0];
	assert.match(id, /^[0-9a-f]{16}$/);
	const root = realpathSync(process.env.OMP_OMNIGENT_STATE_DIR!);
	assert.match(root, /\/omp-omniagent-[^/]+\/bindings$/);
	const work = join(root, identity(realpathSync(process.cwd())), id, "work");
	if (last.toolName === "task") {
		mkdirSync(dirname(join(work, file)));
		writeFileSync(join(work, file), "test-only", { flag: "wx" });
		return call("wait");
	}
	if (last.toolName === "wait") {
		if (text(last).includes("blocked on native approval")) return call("write", { path: `agent://${agent}`, content: "This must not be delivered" });
		if (text(last).includes("## Still Running")) return call("wait");
		return call("omni_transcript", { agent });
	}
	if (last.toolName === "write") return call("omni_transcript", { agent });
	if (!text(last).includes("approval required:")) return { text: text(last) };
	// Only decline this synthetic read in this test's disposable checkout.
	const session = new URL(events().find(e => e.event === "session")!.detail).pathname.slice(3);
	const signal = AbortSignal.timeout(8000);
	const state = await snapshot(session, signal);
	assert.equal(state.workspace, work);
	assert.equal(state.model_override, "gemini-helium-low");
	assert.equal(state.pending_elicitations?.length, 1);
	const pending = state.pending_elicitations![0] as { elicitation_id: string };
	assert.match(pending.elicitation_id, /^elicit_agy_[a-f0-9]+$/);
	assert.ok(JSON.stringify(pending).includes(file));
	const response = await request(`/sessions/${session}/elicitations/${pending.elicitation_id}/resolve`, signal,
		{ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "decline" }) });
	await response.body?.cancel();
	await firstSession("approval-cleared");
	return call("wait");
}

async function interrupt(messages: Message[]) {
	const marker = messages.map(text).join("\n").match(/Interrupt fixture: ([0-9a-f]{8})/)?.[1];
	assert.ok(marker);
	const results = messages.filter(m => m.role === "toolResult");
	const last = results.at(-1);
	const agent = "Reviewer";
	if (!last) return call("task", {
		context: "Isolated interruption and continuation test. No edits or commands.",
		tasks: [{ name: agent, agent: "omni-helium:low", solutionSpace: "Wait for one message.",
			task: `Remember tag ${marker}. Call omp__wait now for my next message, then answer it. No other tools.` }],
	});
	if (last.toolName === "task") {
		await firstSession("tool");
		return call("write", { path: `proc://${agent}/kill`, content: "" });
	}
	const writes = results.filter(m => m.toolName === "write").length;
	if (last.toolName === "write") {
		if (writes === 1) {
			await firstSession("retained");
			return call("omni_transcript", { agent });
		}
		if (writes === 2) return call("omni_resume", { agent });
		if (last.isError) throw new Error(text(last));
		return call("wait");
	}
	if (last.toolName === "wait") return /## Still Running|No reply within/.test(text(last)) ? call("wait") : call("omni_transcript", { agent });
	if (last.toolName === "omni_resume") {
		assert.match(text(last), /No prompt sent/);
		return call("write", { path: `agent://${agent}`, content: "Without using any tools except yield, reply RESUMED and the tag you remember." });
	}
	if (writes === 1) {
		assert.match(text(last), /Reviewer · interrupted/);
		return call("write", { path: `agent://${agent}`, content: "This must not be delivered" });
	}
	return { text: text(last) };
}

// OMP assigns overflow dynamically. Follow up with the actual threaded
// children, not whichever two happened to be last in the request.
function parallel(messages: Message[]) {
	const request = messages.map(text).join("\n").match(/parallel (haiku|helium) ([a-f0-9]{8})/);
	assert.ok(request, "Run live/parallel.ts");
	const [, model, tag] = request;
	const names = [..."ABCDEFGHIJ"].map(suffix => `Lane${suffix}`);
	const results = messages.filter(m => m.role === "toolResult");
	const last = results.at(-1);
	if (!last) return call("task", {
		context: "Independent identity checks. No commands, edits, or tools.",
		tasks: names.map(name => ({ name, agent: `omni-${model}:low`, solutionSpace: "One short reply.",
			task: `Remember code ${tag}-${name}. Reply exactly FIRST ${tag}-${name}.` })),
		wake: "all",
	});
	if (last.isError) throw new Error(`${last.toolName}: ${text(last)}`);
	if (last.toolName === "task" || last.toolName === "write" ||
		last.toolName === "wait" && /## Still Running|No reply within/.test(text(last))) return call("wait");
	const registry = AgentRegistry.global();
	const lanes = names.map(name => {
		const session = registry.get(name)?.session;
		assert.ok(session, `No live session for ${name}`);
		return { name, session: session.sessionManager.getSessionId(), remote: !isLocalAgentSession(session) };
	});
	const threaded = lanes.filter(lane => lane.remote);
	assert.ok(threaded.length >= 2, "Need OMP worker threads enabled and ten concurrent tasks");
	const writes = results.filter(m => m.toolName === "write").length;
	if (last.toolName === "wait") return call("omni_transcript", writes ? { agent: threaded[writes - 1].name } : {});
	if (!writes) {
		const roster = text(last);
		const missing = names.find(name => !roster.includes(`${name} · completed · omni-${model} ·`));
		if (missing) throw new Error(`Not waking a failed batch. ${missing}: ${results.filter(r => r.toolName === "wait").map(text).join("\n").slice(-1800)}`);
	}
	if (writes === threaded.length) return { text: JSON.stringify(lanes) };
	return call("write", { path: `agent://${threaded[writes].name}`, content: "No tools. Reply SECOND followed by the exact code you remember." });
}

function dispatch(messages: Message[]) {
	const base = messages.map(text).join("\n").match(/Dispatch ([a-f0-9]{40})/)?.[1];
	assert.ok(base);
	const results = messages.filter(m => m.role === "toolResult");
	const last = results.at(-1);
	const shell = (command: string) => call("bash", { i: "Checking worker checkout", command });
	if (!last) return shell(`omni_snapshot --baseSha ${base}`);
	if (last.toolName === "bash" && last.isError) throw new Error(text(last));
	const receipt = (index: number) => JSON.parse(text(results[index]).split("\n")[0]);
	const pin = receipt(0);
	if (results.length === 1) {
		assert.match(text(last), /Skip omni_image/);
		return shell(`omni_snapshot --baseSha ${base} --snapshotPatch seed.patch`);
	}
	const seed = receipt(1);
	const read = "Use only your native reader to read base.txt. Report its exact token. No commands or edits.";
	const item = (name: string, task = read, agent = "omni-haiku") => ({ name, task, agent, solutionSpace: "One file read." });
	const contract = (tree: string) => `Before editing, verify \`git rev-parse HEAD\` equals ${seed.headSha} and \`git rev-parse HEAD^{tree}\` equals ${tree}. Use the verified baseline supplied by OMP. ${read}`;
	const tasks = (context: string, ...items: ReturnType<typeof item>[]) => call("task", { context, tasks: items, wake: "all" });
	if (results.length === 2) return tasks("Reject this entire batch", item("RejectedSibling"),
		item("Typo", contract("0".repeat(40)), `omni-haiku:low@${seed.ref}`));
	if (results.length === 3) {
		assert.match(text(last), /Typo: .*conflicts with the assignment/);
		return tasks("Independent private checkouts.", item("Explicit", read, `omni-haiku:low@${pin.ref}`),
			item("Contract", contract(seed.treeSha)), item("Idle"));
	}
	if (results.length === 4) {
		assert.ok(text(last).includes(`Explicit: requested omni-haiku:low@${pin.ref}`), text(last));
		assert.ok(text(last).includes(`Contract: requested omni-haiku@${seed.ref}`), text(last));
		assert.match(text(last), /Idle: unpinned/);
		return tasks("Same assignment under a new name.", item("Duplicate", contract(seed.treeSha), `omni-haiku@${seed.ref}`));
	}
	if (results.length === 5) {
		assert.match(text(last), /Contract is already running/);
		return call("wait");
	}
	if (last.isError || last.toolName === "wait" && /— (failed|cancelled)/.test(text(last))) throw new Error(text(last));
	if (last.toolName === "write" || last.toolName === "task" || last.toolName === "wait" && /## Still Running|No reply within/.test(text(last))) return call("wait");
	if (last.toolName === "wait") return shell("omni_transcript");
	if (text(last).includes('"archive":')) return shell("omni_transcript --agent Idle --limit 1");
	if (text(last).includes("Pinned baseline ·")) {
		assert.ok(text(last).includes(`pinned @${seed.ref}`) && text(last).includes(`headSha=${seed.headSha}`), text(last));
		return call("write", { path: "agent://Idle", content: `Your checkout was refreshed. Read the file again. ${read}` });
	}
	assert.match(text(last), /Contract · completed .*pinned @/);
	if (!results.some(r => r.toolName === "bash" && text(r).includes('"archive":'))) {
		assert.match(text(last), /Idle · completed .*Unpinned HEAD:/);
		return shell(`omni_refresh --agent Idle --ref ${seed.ref}`);
	}
	if (!results.some(r => r.toolName === "task" && text(r).includes("ContextOnly"))) {
		return tasks(`Resolver\nOmni-Snapshot: ${seed.ref}`, item("ContextOnly", `Resolve from the supplied snapshot. ${read}`));
	}
	assert.match(text(last), /ContextOnly · completed .*pinned @/);
	return { text: "Dispatch verified" };
}

function pinned(messages: Message[]) {
	const request = messages.map(text).join("\n").match(/Pin ([a-f0-9]{40}) ([a-f0-9]{40}) ([a-f0-9]{40}) (\d+)/);
	assert.ok(request, "Run live/snapshot.ts");
	const [, baseSha, first, next, count] = request;
	const results = messages.filter(m => m.role === "toolResult");
	const last = results.at(-1);
	if (!last) return call("omni_snapshot", { baseSha: "f".repeat(40) });
	if (results.length === 1) {
		assert.match(text(last), /baseSha must be/);
		return call("omni_snapshot", { baseSha, snapshotPatch: "git-dir:omp-omniagent/smoke/one.patch", treeSha: next });
	}
	if (results.length === 2) {
		assert.match(text(last), /treeSha mismatch/);
		return call("task", { context: "Reject before starting", tasks: [{ name: "Invalid", agent: "omni-haiku@badref",
			task: "This must never run", solutionSpace: "No work" }] });
	}
	if (results.length === 3) {
		assert.match(text(last), /Unknown or expired snapshot ref/);
		return call("omni_snapshot", { baseSha });
	}
	if (last.isError || last.toolName === "wait" && /— (failed|cancelled)/.test(text(last))) throw new Error(text(last));
	const refs = results.slice(3).filter(m => m.toolName === "omni_snapshot").map(m => JSON.parse(text(m).split("\n")[0]).ref as string);
	if (refs.length === 1) return call("omni_snapshot", { baseSha, snapshotPatch: "git-dir:omp-omniagent/smoke/one.patch", treeSha: first });
	if (refs.length === 2) return call("omni_snapshot", { baseSha, snapshotPatch: "git-dir:omp-omniagent/smoke/two.patch", treeSha: next });
	const [pin, seeded, refreshed] = refs;
	if (last.toolName === "omni_snapshot") return call("omni_image", { action: "build", ref: seeded });
	if (last.toolName === "omni_image") return call("task", {
		context: "Use only the native file reader or editor. No commands or delegation.",
		tasks: Array.from({ length: Number(count) }, (_, i) => ({
			name: i === 0 ? "Author" : i === 1 ? "BaseOnly" : `Lane${String.fromCharCode(63 + i)}`,
			agent: i === 1 ? `omni-haiku@${pin}` : `omni-haiku:low@${seeded}`,
			solutionSpace: "Copy one eight-character token.",
			task: i === 0 ? "Read lib/dependency.txt. Remember its token. Create authored.txt with just that token, then report it." :
				`Read ${i === 1 ? "base.txt" : "lib/dependency.txt"} and report its token. No edits.`,
		})), wake: "all",
	});
	if (last.toolName === "task" || last.toolName === "write" ||
		last.toolName === "wait" && /## Still Running|No reply within/.test(text(last))) return call("wait");
	const views = results.filter(m => m.toolName === "omni_transcript").length;
	if (last.toolName === "wait") return call("omni_transcript", { agent: views < 2 ? "Author" : "Resolver" });
	if (last.toolName === "omni_refresh") return call("write", { path: "agent://Author",
		content: "The candidate is refreshed. Read lib/dependency.txt again. Create corrected.txt with its NEW token, then report both the original token you remember and the new one. No other edits." });
	assert.match(text(last), /· completed ·/);
	if (views === 1) {
		assert.match(text(last), /workerPatch=/);
		return call("omni_refresh", { agent: "Author", ref: refreshed });
	}
	if (views === 2) return call("task", {
		context: "Inspect the new candidate. No edits or commands.",
		tasks: [{ name: "Resolver", agent: `omni-haiku@${refreshed}`, solutionSpace: "Read one token.",
			task: "Use the native file reader on lib/dependency.txt. Report its exact token." }],
	});
	return { text: "Finished snapshot checks" };
}

// Test-only coordinator. Runs the host's real task and wait tools, with no model calls for planning or titles.
export default function coordinator(pi: ExtensionAPI) {
	pi.registerProvider("coord", {
		api: "coord-workflow", baseUrl: "http://127.0.0.1", apiKey: "local-workflow",
		models: ["handoff", "wake", "batch", "image", "blocked", "interrupt", "parallel", "snapshot", "dispatch"].map(id => ({ id, name: `Local ${id} protocol`, reasoning: false, input: ["text"],
			contextWindow: 128_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
		streamSimple(model, context, options = {}) {
			return streamStep(model, options.signal, async () => {
				if (model.id === "image" && !options.oneOff) {
					const last = context.messages.findLast(m => m.role === "toolResult");
					return last ? { text: text(last) } : call("omni_image", { action: "build" });
				}
				if (options.oneOff || !context.tools?.some(t => t.name === "task")) return { text: "Check inter-agent handoff" };
				const results = context.messages.filter(m => m.role === "toolResult");
				if (model.id === "blocked") return blocked(context.messages);
				if (model.id === "interrupt") return interrupt(context.messages);
				if (model.id === "parallel") return parallel(context.messages);
				if (model.id === "snapshot") return pinned(context.messages);
				if (model.id === "dispatch") return dispatch(context.messages);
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
						// A dashboard link can exist before the prompt is sent.
						await firstSession("activity");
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
