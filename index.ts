import { appendFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isAgentViewSession, isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { cfgTaskCapEffortAtParent } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { refreshAgentDiscovery } from "@oh-my-pi/pi-coding-agent/task";
import { api, dashboard, localHost, snapshot, trustedWorkspace } from "./src/api";
import { endsRunOnYield } from "@oh-my-pi/pi-coding-agent/task/yield-sections";
import { launchHelp, planRoute, routeFor, workerHelp } from "./src/models";
import { discover } from "./src/discovery";
import { usageProvider, usageReport } from "./src/quota";
import { streamStep } from "./src/steps";
import { identity, Store } from "./src/store";
import { Worker } from "./src/worker";
import { sessionKind } from "./src/assignment";
import { buildSandbox, checkContainer, sandboxVersions } from "./src/container";
import { collect, gcSummary, scheduleGC } from "./src/gc";
import { imageHint, manageImage } from "./src/images";
import { resolutionIds, snapshotMarker, Snapshots } from "./src/dispatch";
import { selectedTarget, type TargetRequest } from "./src/target";
import manifest from "./package.json" with { type: "json" };
import { control, integrationTarget, snapshotReport, targetSnapshot, type Batch } from "./src/jobs";
import { prepareSnapshot, type PreparedSnapshot } from "./src/checkout";
import { skillReader } from "./src/skills";
import { inspectRetained, refreshWorker, resumeWorker } from "./src/recovery";
import { followUp, roster as taskRoster, taskWorkers, Transcripts, type Query } from "./src/transcript";

// OMP reimports the extension for each child but registers the custom API
// process-wide, last registration wins. Route back to the issuing session's
// lifetime, not the factory that happened to register the latest callback.
interface Launch {
	call: string;
	choice: string | null;
	batch?: Batch;
	snapshot?: PreparedSnapshot;
	fingerprint?: string;
}
interface Owner {
	workers: Map<string, Worker>;
	reviews: Map<string, string>;
	notifyReview(content: string): void;
	unwatch?(): void;
	ui?: ExtensionContext["ui"];
	file?: string;
	session?: string;
	transcripts?: Transcripts;
	parent?: Owner;
	agent?: string;
	readOnlyAgent?: boolean;
	parentEffortCeiling?: Effort;
	selected?(): string | undefined;
	launch?: Launch;
	children: Map<string, Launch>;
	skill?: ReturnType<typeof skillReader>;
	rea?: boolean;
}
const key = Symbol.for("omp-omniagent.session-owners");
const processState = globalThis as typeof globalThis & { [key]?: Map<string, Owner> };
const owners = processState[key] ??= new Map();

function bindSkills(site: Owner, skills: ExtensionContext["skills"]) {
	site.skill = skillReader(skills);
	site.rea = skills.some(skill => !skill.hide && skill.name === "reverse-engineer-anything");
}

function selection(model: ReturnType<ExtensionContext["models"]["current"]>, effort?: string) {
	if (model?.provider !== "omnigent") return;
	const level = effort ?? model.thinking?.defaultLevel;
	return `omni-${model.id}${level ? `:${level}` : ""}`;
}

async function settleYield(site: Owner, result: Pick<ToolResultMessage, "toolCallId" | "content" | "isError" | "details">, input?: Record<string, unknown>) {
	if (result.isError) return;
	const details = result.details as { type?: unknown; complete?: unknown; status?: unknown; schemaOverridden?: boolean } | undefined;
	for (const worker of site.workers.values()) {
		const call = worker.steps?.parked;
		if (call?.id !== result.toolCallId || call.name !== "yield") continue;
		const args = input ?? call.arguments;
		if (endsRunOnYield(details ?? args, false)) {
			await worker.settle(call.id, result, !!args.error || details?.status === "aborted" || details?.schemaOverridden === true);
		}
	}
}

async function release(site: Owner) {
	site.unwatch?.();
	if (site.agent) site.parent?.reviews.delete(site.agent);
	for (const [id, other] of owners) if (other === site) owners.delete(id);
	await Promise.allSettled([...site.workers.values()].map(worker => worker.stop()));
	site.workers.clear();
}

// Worker threads have their own extension globals, but OMP dispatches custom
// providers on main. Resolve the actual mirrored child, never the last factory.
async function bindRemote(workspace: string, sessionId: string, issuer: string) {
	const registry = AgentRegistry.global();
	const matches = registry.list().filter(r => r.kind === "sub" && r.session?.sessionManager.getSessionId() === sessionId &&
		realpathSync(r.session.sessionManager.getCwd()) === workspace);
	const ref = matches.length === 1 ? matches[0] : undefined;
	const session = ref?.session;
	const parent = ref?.parentId && registry.get(ref.parentId)?.session;
	if (!ref || !session || isLocalAgentSession(session) || !isAgentViewSession(session) ||
		!parent || parent.instanceKey !== ref.parentSessionKey) return;
	const manager = parent.sessionManager;
	const parentKey = identity(realpathSync(manager.getCwd()), manager.getSessionId());
	const direct = owners.get(parentKey);
	if (!direct) return;
	const site: Owner = {
		agent: ref.id, file: session.sessionFile, parent: direct.parent ?? direct, launch: direct.children.get(ref.id),
		workers: new Map(), reviews: new Map(), children: new Map(), notifyReview: direct.notifyReview,
		selected: () => selection(session.model, session.thinkingLevel),
	};
	const unsubscribe = session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "toolResult") {
			for (const worker of site.workers.values()) worker.steps?.remember(event.message);
			if (event.message.toolName === "yield") void settleYield(site, event.message).catch(error =>
				site.parent?.ui?.notify(`${ref.id}: ${error}`, "error"));
		} else if (event.type === "agent_end") {
			const last = event.messages.findLast(m => m.role === "assistant");
			if (last?.role === "assistant" && ["aborted", "error"].includes(last.stopReason)) void site.workers.get(issuer)?.cancel();
		}
	});
	try {
		// subscribe starts the view; a round trip lets the initial branch and
		// skill catalog arrive before reading the role's permissions.
		await session.settleInFlightMessagePersistence();
		const init = session.sessionManager.getBranch().find(e => e.type === "session_init");
		if (!init || registry.get(ref.id) !== ref || ref.session !== session || owners.get(parentKey) !== direct) return;
		const existing = owners.get(issuer);
		if (existing) return existing;
		bindSkills(site, session.skills);
		site.readOnlyAgent = init.readOnly;
		site.parentEffortCeiling = init.parentEffortCeiling;
		const off = registry.onChange(event => {
			if (event.ref.id !== ref.id) return;
			if (event.type === "removed" || event.ref !== ref || ref.session !== session ||
				ref.status === "parked" || ref.status === "aborted") void release(site);
		});
		site.unwatch = () => { off(); unsubscribe(); };
		owners.set(issuer, site);
		return site;
	} finally {
		if (!site.unwatch) unsubscribe();
	}
}

export default async function omnigent(pi: ExtensionAPI) {
	let roster = await discover();
	const workers = new Map<string, Worker>();
	const trace = process.env.OMP_OMNIGENT_TRACE;
	const owner: Owner = {
		workers, children: new Map(), reviews: new Map(),
		// An aside ends an interruptible wait without interrupting unrelated tools.
		notifyReview(content) {
			pi.sendMessage({ customType: "omni-approval", content, display: true }, { deliverAs: "aside" });
		},
	};
	const spawns = new Map<string, Map<number, Launch>>();
	const snapshots = new Snapshots();
	function snapshotSession(ctx: ExtensionContext) {
		return ctx.agent.kind === "main" ? ctx.sessionManager.getSessionId() : undefined;
	}
	function childFor(id: string) {
		for (const child of owners.values()) {
			if (child.parent === owner && child.agent === id) return child;
		}
	}
	function selected(id: string) {
		return childFor(id)?.selected?.();
	}
	function spawnCeiling(ctx: ExtensionContext) {
		const level = pi.getThinkingLevel();
		if (!level || level === "inherit") return;
		const session = AgentRegistry.global().get(ctx.agent.id)?.session;
		if (session && isLocalAgentSession(session) && !cfgTaskCapEffortAtParent.get(session.settings)) return;
		return level;
	}
	function report(owner: Owner, session: string, event: string, detail: string) {
		const ui = owner.parent?.ui ?? owner.ui;
		// Only routing, activity labels and dashboard IDs, never prompts, arguments or MCP capabilities.
		if (trace) appendFileSync(trace, JSON.stringify({ time: Date.now(), session, event, detail }) + "\n", { mode: 0o600 });
		if (owner.parent && owner.agent) {
			const { parent, agent } = owner;
			if (event === "approval") {
				const message = `${agent} blocked on native approval: ${detail}. Ask the user to review it. Do not resend the task.`;
				parent.reviews.set(agent, message);
				try { parent.notifyReview(message); }
				catch { /* Keep the UI and wait result available during parent teardown. */ }
			} else if (event === "approval-cleared" || event === "completed" || event === "retained") {
				parent.reviews.delete(agent);
			}
		}
		if (event === "session" || event === "approval" || event === "interruption-unconfirmed") {
			const label = event === "session" ? "Omnigent" : event === "approval" ? "Review native approval" : "Could not confirm interruption; inspect";
			const message = `${label}${owner.agent ? ` (${owner.agent})` : ""}: ${detail}`;
			if (ui) ui.notify(message, event === "session" ? "info" : "warning");
			else console.error(message);
		}
		if (event === "integration" || event === "retained" || event === "transcript-error") {
			const line = `${owner.agent ?? "Omnigent"}: ${detail}`;
			if (ui) ui.notify(line, event === "integration" ? "info" : "warning");
			else console.error(line);
		}
		if (event === "route" || event === "activity" || event === "completed") {
			ui?.setStatus("omnigent", `Omnigent · ${detail}`);
		}
	}

	function bind(_: unknown, ctx: ExtensionContext) {
		owner.ui = ctx.hasUI ? ctx.ui : undefined;
		const file = ctx.sessionManager.getSessionFile();
		if (owner.file !== file) owner.reviews.clear();
		owner.file = file;
		owner.session = ctx.sessionManager.getSessionId();
		bindSkills(owner, ctx.skills);
		if (ctx.agent.kind === "sub") {
			owner.agent = ctx.agent.id;
			// Honor OMP's declared role restriction, never infer permissions from task prose.
			const init = ctx.sessionManager.getBranch().find(e => e.type === "session_init");
			owner.readOnlyAgent = init?.readOnly;
			// A live worker retains its launch ceiling even if the parent changes effort.
			owner.parentEffortCeiling = init?.parentEffortCeiling;
			owner.selected = () => selection(ctx.models.current(), pi.getThinkingLevel());
			const parent = ctx.sessionManager.getHeader()?.parentSession;
			if (parent) {
				const direct = [...owners.values()].find(other => other !== owner && other.file === parent);
				owner.parent = direct?.parent ?? direct;
				owner.launch ??= direct?.children.get(ctx.agent.id);
			}
		}
		const directory = ctx.sessionManager.getArtifactsDir();
		if (!owner.parent && owner.transcripts?.directory !== directory) {
			owner.transcripts?.close();
			owner.transcripts = new Transcripts(directory);
		}
		owners.set(identity(realpathSync(ctx.cwd), ctx.sessionManager.getSessionId()), owner);
	}

	const provider: Parameters<ExtensionAPI["registerProvider"]>[1] = {
		api: "omnigent-native", baseUrl: api, apiKey: "local-native-session", usage: usageProvider,
		streamSimple(model, context, options = {}) {
			return streamStep(model, options.signal, async () => {
				const kind = sessionKind(options);
				if (!options.sessionId || !kind) {
					throw new Error("Use Omnigent for coding sessions, /btw and compaction. Select a separate utility model for background inference.");
				}
				const workspace = realpathSync(options.cwd || process.cwd());
				const session = options.sessionId;
				const key = identity(workspace, session);
				const issuingSession = kind === "btw" ? options.parentSessionId! : session;
				const issuer = issuingSession === session ? key : identity(workspace, issuingSession);
				const host = owners.get(issuer) ?? await bindRemote(workspace, issuingSession, issuer);
				if (!host) throw new Error("Cannot identify the issuing OMP session. No native task started.");
				const profile = roster.catalog.get(model.id);
				if (kind === "compact") {
					// Summary and split-turn requests may run concurrently with the
					// parent and with each other, all under the parent's OMP id.
					const side = `${session}:compact:${crypto.randomUUID()}`;
					const temporary = new Worker(workspace, side, (event, detail) => report(host, side, event, detail));
					try { return await temporary.step(profile, context, options); }
					finally { await temporary.stop(); }
				}
				let worker = host.workers.get(key);
				if (!worker) {
					const group = host.parent ?? host;
					worker = new Worker(workspace, session, (event, detail) => report(host, session, event, detail), {
						agent: host.agent, coordinator: host.parent?.session, ...(kind === "main" ? host.launch : undefined), skill: host.skill,
						transcripts: group.transcripts, rea: host.rea, readOnlyAgent: host.readOnlyAgent,
						peer: id => [...owners.values()].some(site => site !== host && site.parent === group && site.agent === id),
					});
					host.workers.set(key, worker);
				}
				return worker.step(profile, context, options);
			});
		},
	};
	function registerModels() {
		const { models } = roster.catalog;
		if (models.length) pi.registerProvider("omnigent", { ...provider, models });
		else pi.unregisterProvider("omnigent");
	}
	if (roster.catalog.models.length) registerModels();

	// Task descriptions may have been cached before the extension ran. Use
	// OMP's own rescan, with the exact extension roots of the live session.
	async function rescan(ctx: ExtensionContext) {
		const session = AgentRegistry.global().get(ctx.agent.id)?.session;
		await refreshAgentDiscovery(ctx.cwd, session?.effectiveExtensionRoots);
	}
	async function refresh(ctx: ExtensionContext, force: boolean) {
		const next = await discover(force);
		const changed = !isDeepStrictEqual(roster.catalog.profiles, next.catalog.profiles);
		roster = next;
		if (changed) registerModels();
		if (changed || next.changed || force) await rescan(ctx);
	}
	pi.on("before_agent_start", async (_, ctx) => {
		if (ctx.agent.kind === "main" && Date.now() >= roster.until) await refresh(ctx, false);
	});

	function guidance(id: string) {
		const blocked = owner.reviews.get(id);
		if (blocked) return blocked;
		const run = owner.transcripts?.latest(id);
		if (run && run.agent === id) return followUp(run);
	}
	function reviews() {
		return `Waiting for user review:\n${[...owner.reviews.values()].join("\n")}`;
	}
	// OMP's generic idle/resume hint describes its own IRC ref, not whether
	// the retained native checkout can accept a new assignment.
	function correctHint(text: string) {
		if (!text.includes("message it via `write agent://")) return text;
		return text.replace(/^([\w-]+) (?:is now idle|was stopped but is still resumable) — message it via `write agent:\/\/\1` to (?:follow up|resume); transcript (?:at history:\/\/\1|unavailable)$/gm,
			(line, id) => guidance(id) ?? line)
			.replace(/the agent is still live with its full context; message it via `write agent:\/\/([\w-]+)` to resume instead of redoing the work\./g,
				(line, id) => guidance(id) ?? line);
	}
	pi.on("context", event => {
		if (!owner.transcripts) return;
		let changed = false;
		for (const m of event.messages) {
			if (m.role !== "custom" || m.customType !== "async-result") continue;
			if (typeof m.content === "string") {
				const next = correctHint(m.content);
				if (next !== m.content) { m.content = next; changed = true; }
			} else for (const block of m.content) {
				if (block.type !== "text") continue;
				const next = correctHint(block.text);
				if (next !== block.text) { block.text = next; changed = true; }
			}
		}
		if (changed) return { messages: event.messages };
	});

	// OMP reserves an agent ID per spawn. Only siblings explicitly routed through
	// this provider share a verification gate; unrelated task tools are unchanged.
	pi.on("tool_call", async (event, ctx) => {
		const input = event.input as Record<string, unknown>;
		if (event.toolName === "wait" && owner.reviews.size) {
			const jobs = ctx.getAsyncJobSnapshot()?.running;
			if (jobs?.length && jobs.every(j => j.type === "task" && owner.reviews.has(j.agentId ?? j.id))) {
				return { block: true, reason: reviews() };
			}
		}
		// Keep native write as the sole authority for targeting, ownership,
		// permissions, policy, effort ceilings and the selection receipt.
		if (event.toolName === "write" && typeof input.content === "string") {
			const direct = /^agent:\/\/([^/?#]+)(?:\?progress)?$/.exec(String(input.path));
			if (direct) {
				const reason = guidance(direct[1]);
				if (reason) return { block: true, reason: `Not delivered. ${reason}` };
				return;
			}
			const target = /^agent:\/\/([^/?#]+)\/(model|effort)$/.exec(String(input.path));
			if (!target) return;
			const worker = childFor(target[1]);
			const current = worker?.selected?.();
			if (!current) return;
			const raw = input.content.trim();
			try {
				const cap = worker.parentEffortCeiling;
				const content = target[2] === "model" ? roster.catalog.selector(raw, cap)?.canonical :
					roster.catalog.effortFor(current.split(":")[0], raw, cap);
				if (content && content !== input.content) return { input: { ...input, content } };
				if (!content && /^(omni-|omnigent\/)/i.test(raw)) return { block: true, reason: roster.catalog.help(cap) };
			} catch (error) { return { block: true, reason: String(error) }; }
			return;
		}
		if (event.toolName !== "task") return;
		const tasks = Array.isArray(input.tasks) ? input.tasks : [input];
		const requests = new Map<number, Launch>();
		const ceiling = spawnCeiling(ctx);
		const context = typeof input.context === "string" ? input.context : "";
		const session = snapshotSession(ctx);
		const candidates = new Map<string, PreparedSnapshot | undefined>();
		let count = 0;
		let normalized: typeof tasks | undefined;
		for (const [i, t] of tasks.entries()) {
			try {
				const [agent, ref, extra] = typeof t?.agent === "string" ? t.agent.trim().split("@") : [];
				const choice = roster.catalog.taskAgent(ref === undefined ? t : { ...t, agent }, !!input.isolated, ceiling);
				if (choice === undefined) continue;
				if (extra !== undefined) throw new Error("Use one @<ref> per Omni worker");
				const launch: Launch = { call: event.toolCallId, choice };
				requests.set(i, launch);
				let task = t.task;
				if (typeof task !== "string" || !task.trim()) throw new Error("Supply a task for the Omni worker");
				const pinned = choice && snapshots.forTask(session, ref, context, task);
				const resolves = resolutionIds(context, task);
				const group = resolves.join(" ");
				if (session && !candidates.has(group)) {
					// Freeze once per call (separate private inputs for conflict resolvers).
					trustedWorkspace();
					candidates.set(group, await targetSnapshot(ctx.cwd, session, resolves));
				}
				const candidate = candidates.get(group);
				if (resolves.length && !candidate) throw new Error("Omni-Resolve needs an integration target on the coordinator");
				if (candidate && (!choice || pinned)) throw new Error("An integration target is active. Use a direct omni-* agent without a manual pin or model override.");
				const snapshot = candidate ?? pinned;
				if (!snapshot) count++;
				if (!choice) continue;
				const role = choice.split(":")[0];
				if (snapshot) {
					launch.snapshot = snapshot;
					if (!snapshotMarker(task)) task += `\nOmni-Snapshot: ${snapshot.info.ref}`;
				}
				// A different name (or another worker finishing in the meantime)
				// does not make a second copy of a live assignment independent.
				launch.fingerprint = candidate?.target ? identity(role, candidate.target.id, group, t.task) :
					snapshot ? identity(role, snapshot.info.headSha, task) : identity(role, context, task);
				for (const job of ctx.getAsyncJobSnapshot()?.running ?? []) {
					const id = job.agentId ?? job.id;
					if (job.type === "task" && owner.children.get(id)?.fingerprint === launch.fingerprint) {
						throw new Error(`${id} is already running this assignment. Use wait or omni_transcript --agent ${id}. Give independent workers distinct tasks.`);
					}
				}
				if (role !== t.agent || task !== t.task) {
					normalized ??= tasks.slice();
					normalized[i] = { ...t, agent: role, task };
				}
			} catch (error) { return { block: true, reason: `${t?.name ?? `Task ${i + 1}`}: ${error} No workers launched for this call.` }; }
		}
		if (!requests.size) return;
		if (count > 1) {
			const batch = { id: crypto.randomUUID(), size: count };
			for (const request of requests.values()) if (!request.snapshot) request.batch = batch;
		}
		spawns.set(event.toolCallId, requests);
		if (normalized) return { input: Array.isArray(input.tasks) ? { ...input, tasks: normalized } : normalized[0] };
	});
	pi.on("before_subagent_spawn", event => {
		// OMP can return the task receipt before a queued child starts. After
		// that point use its allocated ID, not a potentially reused tool-call ID.
		const { parentToolCallId: call, spawnKey: id } = event;
		const bound = id ? owner.children.get(id) : undefined;
		if (id) owner.children.delete(id);
		if (!call) return;
		const request = bound?.call === call ? bound : spawns.get(call)?.get(event.itemIndex ?? 0);
		if (!request) {
			if (event.agent.startsWith("omni-")) return { block: true, reason: "Missing Omni launch binding. Refusing to start on an unverified baseline." };
			return;
		}
		if (!id) return { block: true, reason: "Cannot bind the launch to a unique OMP worker" };
		owner.children.set(id, request);
		if (!request.choice) return;
		const [role, level] = request.choice.split(":");
		if (!level && !request.snapshot) return;
		const base = `omnigent/${role.slice(5)}`;
		// Never override a custom route to satisfy a snapshot or effort suffix.
		if (event.agent !== role || event.patterns.length !== 1 || event.patterns[0].split(":")[0] !== base) {
			return { block: true, reason: `Cannot apply ${request.choice} to a customized route. Select an unmodified Omni worker.` };
		}
		if (level) return { model: `${base}:${level}`, note: request.choice };
	});

	let stopGC: (() => void) | undefined;
	pi.on("session_start", async (event, ctx) => {
		bind(event, ctx);
		if (ctx.agent.kind === "sub" || stopGC) return;
		if (roster.changed) await rescan(ctx);
		stopGC = scheduleGC(result => {
			const message = result ? gcSummary(result) : "Omnigent cleanup incomplete. Inspect /omni gc --dry-run.";
			report(owner, ctx.sessionManager.getSessionId(), "gc", message);
			if (!result || result.removed || result.stopped) owner.ui?.notify(message, result ? "info" : "warning");
		});
	});
	pi.on("session_switch", bind);
	pi.on("agent_start", bind);
	pi.on("message_end", ({ message }) => {
		if (message.role !== "toolResult") return;
		for (const worker of workers.values()) worker.steps?.remember(message);
	});
	pi.on("tool_result", async event => {
		if (event.toolName === "wait" && owner.transcripts) {
			const content = event.content.map(block => block.type === "text" ? { ...block, text: correctHint(block.text) } : block);
			if (owner.reviews.size && !event.isError) content.push({ type: "text", text: `\n${reviews()}` });
			return { content };
		}
		if (event.toolName === "task") {
			const launches = spawns.get(event.toolCallId);
			spawns.delete(event.toolCallId);
			if (event.isError) return;
			const workers = taskWorkers(event.details);
			if (!workers.length) return;
			const links = workers.map(({ id, index }) => {
				const launch = launches?.get(index);
				if (launch) owner.children.set(id, launch);
				const pin = launch?.snapshot?.info;
				const requested = pin && launch?.snapshot?.target ? `Integration target · ${launch.choice} · tree=${pin.treeSha.slice(0, 12)} · automatic return` :
					pin ? `requested ${launch?.choice}@${pin.ref} · head=${pin.headSha.slice(0, 12)} · tree=${pin.treeSha.slice(0, 12)}` :
						"unpinned · committed HEAD";
				return `${id}: ${requested} · omni_transcript({agent:"${id}"}) · history://${id}?detail=full`;
			});
			return { content: [...event.content, { type: "text" as const, text: `\nNative activity and OMP conversation:\n${links.join("\n")}\n${workerHelp(workers[0].id)}` }] };
		}
		if (event.toolName === "write") {
			const control = /^agent:\/\/([^/?#]+)\/(?:model|effort)$/.exec(String(event.input.path));
			if (!control || !selected(control[1])) return;
			const text = guidance(control[1]) ?? (event.isError ? workerHelp(control[1]) :
				`Next native turn only; no prompt sent or running turn interrupted. When idle, write follow-up to agent://${control[1]}. Check omni_transcript({agent:"${control[1]}"}) for the native report.`);
			return { content: [...event.content, { type: "text" as const, text: `\n${text}` }] };
		}
		if (event.toolName === "yield") await settleYield(owner, event, event.input);
	});
	pi.on("agent_end", async (event, ctx) => {
		// A parked call can outlive the provider stream's signal. Cancel its
		// worker even when the aborted OMP loop never sends another step.
		const last = event.messages.findLast(m => m.role === "assistant");
		if (last?.role !== "assistant" || !["aborted", "error"].includes(last.stopReason)) return;
		const key = identity(realpathSync(ctx.cwd), ctx.sessionManager.getSessionId());
		await workers.get(key)?.cancel();
	});
	pi.on("session_shutdown", async () => {
		stopGC?.();
		stopGC = undefined;
		owner.ui = undefined;
		owner.reviews.clear();
		const closing = [release(owner)];
		for (const site of owners.values()) if (site.parent === owner && site.unwatch) closing.push(release(site));
		await Promise.all(closing);
		owner.transcripts?.close();
		owner.children.clear();
		spawns.clear();
		snapshots.clear();
	});

	async function detach(ctx: ExtensionContext) {
		const cwd = realpathSync(ctx.cwd);
		const session = ctx.sessionManager.getSessionId();
		const key = identity(cwd, session);
		const worker = workers.get(key);
		if (worker?.busy) throw new Error("Interrupt this session before detaching");
		await worker?.stop();
		workers.delete(key);
		new Store(cwd, session).forget();
		ctx.ui.setStatus("omnigent", undefined);
	}
	pi.on("session_clear", (_, ctx) => detach(ctx));
	pi.on("session_branch", (event, ctx) => event.reason === "branch" ? detach(ctx) : undefined);
	pi.on("session_tree", (_, ctx) => detach(ctx));
	function workerHistory(ctx: ExtensionContext) {
		trustedWorkspace();
		if (ctx.agent.kind !== "main" || !owner.transcripts) throw new Error("Only the OMP orchestrator can manage its native workers");
		return owner.transcripts;
	}
	async function transcript(ctx: ExtensionContext, query: Query & { nativeOffset?: number }) {
		const book = workerHistory(ctx);
		if (query.nativeOffset !== undefined && (!query.agent || query.before !== undefined ||
			!Number.isSafeInteger(query.nativeOffset) || query.nativeOffset < 0)) throw new Error("Use a worker name and a nonnegative nativeOffset without before");
		const history = book.view(query, taskRoster(ctx), selected);
		if (!query.agent) return `${history}\n${roster.catalog.help(spawnCeiling(ctx))}`;
		const run = book.latest(query.agent);
		if (!run) return history;
		const info = await inspectRetained(realpathSync(ctx.cwd), book, query.agent, query.nativeOffset)
			.catch(() => "Native state unavailable; not confirmed idle. Inspect /omni status. Do not resend.");
		if (query.nativeOffset !== undefined) return info || "No retained AGY response for this worker.";
		const baseline = run.pinned ? await snapshotReport(ctx.cwd, run) : undefined;
		return [history, baseline, info, followUp(run)].filter(Boolean).join("\n");
	}

	// Coordinator tools are not exposed by the MCP bridge to sandboxed workers.
	const { Type } = pi.typebox;
	async function targetControl(ctx: ExtensionContext, args: TargetRequest) {
		workerHistory(ctx);
		if (args.action !== "status" && ctx.getAsyncJobSnapshot()?.running.some(job => job.type === "task")) {
			throw new Error("Set or clear the integration target between assignments, not while tasks are running");
		}
		const details = await integrationTarget(ctx.cwd, ctx.sessionManager.getSessionId(), args);
		const help = details.active ?
			"Integration target. Delegate ordinary omni-* tasks without refs. Returns apply here uncommitted. Wait, review here, then write corrections to agent://Name. For conflicts, give a fresh resolver the reported Omni-Resolve: line." :
			"Ordinary delegation uses committed HEAD and the repository merge policy. Clearing a target never deletes its files.";
		return { content: [{ type: "text" as const, text: `${JSON.stringify(details)}\n${help}` }], details };
	}

	pi.registerTool({
		name: "omni_target", label: "Omni integration worktree", approval: "exec",
		description: "Coordinator only. Create a detached candidate for this OMP session or set a clean detached linked worktree in the same repository. Ordinary Omni tasks and follow-ups automatically see its current files and return edits there, not to your branch. Status lists jobs and conflicts. Clear only detaches; keep the path for review and delivery.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("create"), Type.Literal("set"), Type.Literal("status"), Type.Literal("clear")]),
			baseSha: Type.Optional(Type.String({ description: "Create only. Full local commit ID; defaults to HEAD. Never includes dirty source files." })),
			path: Type.Optional(Type.String({ description: "Set only. Absolute path to a clean detached linked checkout, outside your current checkout." })),
		}),
		async execute(_id, args, _signal, _update, ctx) { return targetControl(ctx, args); },
	});
	pi.registerTool({
		name: "omni_snapshot", label: "Pin an Omni worker baseline", approval: "exec",
		description: "Freeze a full commit SHA and/or repository-relative Git patch for new Omni workers. Never send patch text. Supply baseSha or snapshotPatch. Use the returned ref in tasks[].agent = omni-<name>[:effort]@<ref>. Pinned jobs export only worker changes; find workerPatch with omni_transcript({agent}).",
		parameters: Type.Object({
			baseSha: Type.Optional(Type.String({ description: "Full local commit SHA. Defaults to HEAD at registration for a patch." })),
			snapshotPatch: Type.Optional(Type.String({ description: "File relative to OMP's Git root, or git-dir:omp-omniagent/<id>/candidate.patch under its --absolute-git-dir (no worktree changes). Stage new files and dependencies; generate git diff --cached --binary --full-index --no-renames <baseSha>." })),
			treeSha: Type.Optional(Type.String({ description: "Expected Git tree of the complete candidate (git write-tree). Recommended." })),
			patchSha256: Type.Optional(Type.String({ description: "Expected SHA-256 of the exact patch file." })),
		}),
		async execute(_id, args, signal, _update, ctx) {
			workerHistory(ctx);
			const session = ctx.sessionManager.getSessionId();
			const value = await prepareSnapshot(ctx.cwd, args);
			signal?.throwIfAborted();
			const prepared = snapshots.register(session, value);
			const { ref, baseSha, headSha, treeSha, patchSha256 } = prepared.info;
			const details = { ref, baseSha, treeSha, headSha, patchSha256, manifests: prepared.manifests };
			const help = `Append @${ref} to tasks[].agent (e.g. omni-claude:medium@${ref}), or put a separate line "Omni-Snapshot: ${ref}" in task context for the whole Omni batch. Check the launch receipt and use wait, not another task. Repository-relative paths only.`;
			return { content: [{ type: "text", text: `${JSON.stringify(details)}\n${help} ${imageHint(prepared.manifests, ref)} No worker launched.` }], details };
		},
	});
	pi.registerTool({
		name: "omni_refresh", label: "Refresh a retained Omni checkout", approval: "exec",
		description: "Refresh a finished pinned author or pin an idle unpinned worker with no changes using an omni_snapshot ref. Preserves checkout, export and conversation. Sends no message; then write one correction to agent://Name.",
		parameters: Type.Object({ agent: Type.String(), ref: Type.String() }),
		async execute(_id, args, signal, _update, ctx) {
			const details = await refreshWorker(realpathSync(ctx.cwd), workerHistory(ctx), args.agent, snapshots.get(snapshotSession(ctx), args.ref), signal ?? AbortSignal.timeout(120_000));
			for (const worker of childFor(details.agent)?.workers.values() ?? []) {
				const work = worker.journal?.work;
				if (work?.id === details.work) work.pinned = true;
			}
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	});
	pi.registerTool({
		name: "omni_transcript", label: "Omnigent worker history", approval: "read",
		description: `Shell: omni_transcript (no arguments) lists roles, efforts, examples and jobs; omni_transcript --agent Writer shows checkout, native activity, approvals and recovery. JSON tool: {} or {agent:"Writer"}. ${launchHelp} Read a recovered AGY answer with nativeOffset:0. OMP conversation: history://Name?detail=full. Change a child via write agent://Name/model or agent://Name/effort.`,
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Task name (Writer, not omni-claude), or a 16-character work ID for one run" })),
			before: Type.Optional(Type.Integer({ minimum: 1, description: "Earlier than the returned event cursor" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 80, description: "Recent event count (default 24)" })),
			nativeOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Page an available native AGY answer after interruption. Start at 0; follow Next." })),
		}),
		async execute(_id, args, _signal, _update, ctx) {
			return { content: [{ type: "text", text: await transcript(ctx, args) }], details: {} };
		},
	});
	pi.registerTool({
		name: "omni_resume", label: "Prepare an interrupted Omni worker", approval: "exec",
		description: "After inspecting omni_transcript, allow one new follow-up on the same interrupted worker and checkout. Does not send or replay any message, start a new worker or merge. Never use for unconfirmed dispatch.",
		parameters: Type.Object({ agent: Type.String({ description: "Worker name or 16-character work ID from this OMP session" }) }),
		async execute(_id, args, signal, _update, ctx) {
			const timeout = AbortSignal.timeout(12_000);
			const text = await resumeWorker(realpathSync(ctx.cwd), workerHistory(ctx), args.agent, signal ? AbortSignal.any([signal, timeout]) : timeout);
			return { content: [{ type: "text", text }], details: {} };
		},
	});
	pi.registerTool({
		name: "omni_image", label: "Claude project image", approval: "exec",
		description: "Prepare Claude dependencies from the active integration target or otherwise committed HEAD (root uv, requirements.txt, npm or Bun). Pass ref for an explicit omni_snapshot. No source checkout, credentials or host shell.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("status"), Type.Literal("build"), Type.Literal("reset")]),
			ref: Type.Optional(Type.String({ description: "For build only: an omni_snapshot ref in this session." })),
			setup: Type.Optional(Type.String({ maxLength: 8192, description: "Optional replacement Linux sh setup for build only, no secrets. Runs non-root in /opt/omp/project with committed dependency manifests. Install to .venv, node_modules or bin here, e.g. uv venv && uv pip install pytest." })),
		}),
		async execute(_id, args, signal, _update, ctx) {
			trustedWorkspace();
			const session = snapshotSession(ctx);
			const prepared = args.ref !== undefined ? snapshots.get(session, args.ref) :
				args.action === "build" && session ? await targetSnapshot(ctx.cwd, session) : undefined;
			const text = await manageImage(ctx.cwd, args.action, args.setup?.trim(), signal ?? AbortSignal.timeout(620_000), prepared);
			return { content: [{ type: "text", text }], details: {} };
		},
	});
	pi.registerCommand("omni", {
		description: "Omnigent fleet: setup, models, refresh, status, target, transcript, resume, diff, merge, discard, cleanup, gc, image, scope, verify, policy, usage, doctor, detach",
		getArgumentCompletions(prefix) {
			const actions = ["status", "target create", "target set ", "target status", "target clear", "transcript", "resume ", "models", "refresh", "setup", "diff ", "merge ", "discard ", "cleanup", "gc --dry-run", "gc", "scope ", "verify ", "policy verified",
				"policy manual", "policy never", "image status", "image build", "image reset", "usage", "doctor", "detach", "help", ...roster.catalog.models.map(m => m.id)];
			return actions.filter(name => name.startsWith(prefix)).map(value => ({ value, label: value }));
		},
		async handler(args, ctx) {
			const action = args.trim();
			if (action === "help") {
				ctx.ui.notify([
					"/omni setup: build the bundled Claude worker image after starting Apple Container. Not needed for agy.",
					"/omni models: installed worker names, efforts and controls. /omni refresh: rediscover both native model pickers now.",
					launchHelp,
					"/omni <name>[:effort] changes THIS session instead. Use omni_transcript({}) for a task example.",
					"When available, omni-auto uses Neon then Opus 5.6 on confirmed Gemini exhaustion. No retry of submitted work.",
					"Private Git checkouts. AGY runs on macOS in auto mode; declared read-only agents and side sessions use plan. Claude runs only in Apple Container. Review remaining approvals in the dashboard.",
					"/omni status: work IDs and live sessions. /omni scope <dir>: narrow the writable path (. resets).",
					"/omni target create [commit] | set <path> | status | clear: integrate ordinary Omni tasks in a dedicated detached worktree. Automatic snapshots and corrections. Review before delivery; clear leaves files.",
					"omni_snapshot({baseSha,snapshotPatch,treeSha}) pins a candidate. Append @ref to the agent. Use omni_transcript for workerPatch. omni_refresh({agent,ref}) updates a finished author or pins an idle unchanged worker before IRC.",
					"/omni transcript [Name|work ID] [before]: running and past native activity. Agent tool: omni_transcript({agent:\"Name\"}).",
					"/omni transcript Name native [offset]: read a recovered AGY answer. Approval requests wake the parent; review in the linked terminal.",
					"/omni resume Name|work ID: allow one new follow-up after a confirmed interruption. No replay, restart or merge.",
					"Read history://Name?detail=full for the OMP task and IRC, agent://Name for the published result.",
					"/omni policy verified|manual|never: automatic after checks (default), explicit merge, or hold.",
					"/omni verify <command>|auto: checks run in a disposable checkout. /omni diff <id>: inspect patch.",
					"/omni merge <id> [id…]: verify and fast-forward. /omni discard <id>: delete. /omni cleanup: remove finished work.",
					"/omni gc --dry-run: preview across all projects. /omni gc: stop abandoned VMs after 1h and reclaim pristine checkouts after 7 days.",
					"Idle Claude workers save a private checkpoint and release the VM disk. Follow-ups restore automatically.",
					"GC runs at startup and every 15 minutes. Interrupted work, unconfirmed turns and pending patches are retained.",
					"/omni image build: prepare committed root uv, requirements.txt, npm or Bun dependencies. /omni image status | reset.",
					"/omni image build <sh command>: custom setup in /opt/omp/project (.venv, node_modules, bin). No credentials. Agents can use omni_image.",
					"/omni usage: reported limits. /omni doctor: check routing. /omni detach: forget this binding only.",
				].join("\n"));
				return;
			}
			if (/^target(?:\s|$)/.test(action)) {
				const [, op = "status", value] = /^target(?:\s+(\S+)(?:\s+(.+))?)?$/.exec(action)!;
				if (op !== "status" && op !== "clear" && op !== "set" && op !== "create" || value && (op === "status" || op === "clear")) {
					throw new Error("Use /omni target create [commit] | set <path> | status | clear");
				}
				const result = await targetControl(ctx, { action: op, baseSha: op === "create" ? value : undefined, path: op === "set" ? value : undefined });
				ctx.ui.notify(result.content[0].text);
				return;
			}
			if (action === "setup") {
				trustedWorkspace();
				ctx.ui.notify("Building the bundled Apple Container image. The first build downloads Claude Code and developer tools.");
				ctx.ui.notify(await buildSandbox());
				return;
			}
			if (action === "models" || action === "refresh") {
				if (action === "refresh") {
					trustedWorkspace();
					if (!ctx.isIdle()) throw new Error("Refresh native models between turns");
					await refresh(ctx, true);
				}
				ctx.ui.notify([...roster.notes, roster.catalog.help(spawnCeiling(ctx))].join("\n"));
				return;
			}
			const choice = roster.catalog.selector(action);
			if (choice) {
				if (!ctx.isIdle()) throw new Error("Change native models between turns");
				const model = ctx.models.resolve(`omnigent/${choice.id}`);
				if (!model || !await pi.setModel(model)) throw new Error("Could not select the Omnigent worker");
				// OMP otherwise carries the previous model's effort across a switch.
				pi.setThinkingLevel(choice.level);
				ctx.ui.notify(`Selected omnigent/${choice.id} · ${pi.getThinkingLevel()} for this session. Change effort with /effort.`);
				return;
			}
			if (action === "detach") {
				await detach(ctx);
				ctx.ui.notify("Detached. Retained work is listed by /omni status.");
				return;
			}
			if (/^transcript(\s|$)/.test(action)) {
				const [, agent, before, offset, extra] = action.split(/\s+/);
				if (extra || offset && before !== "native") throw new Error("Usage: /omni transcript [Name|work ID] [before|native [offset]]");
				ctx.ui.notify(await transcript(ctx, before === "native" ? { agent, nativeOffset: Number(offset ?? 0) } :
					{ agent, before: before ? Number(before) : undefined }));
				return;
			}
			if (/^resume(\s|$)/.test(action)) {
				const [, target, extra] = action.split(/\s+/);
				if (!target || extra) throw new Error("Usage: /omni resume <Name|work ID>");
				ctx.ui.notify(await resumeWorker(realpathSync(ctx.cwd), workerHistory(ctx), target, AbortSignal.timeout(12_000)));
				return;
			}
			if (/^image(\s|$)/.test(action)) {
				trustedWorkspace();
				const [, operation = "status", setup] = action.match(/^image(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/)!;
				const session = snapshotSession(ctx);
				const prepared = operation === "build" && session ? await targetSnapshot(ctx.cwd, session) : undefined;
				ctx.ui.notify(await manageImage(ctx.cwd, operation, setup, AbortSignal.timeout(620_000), prepared));
				return;
			}
			if (/^gc(\s|$)/.test(action)) {
				trustedWorkspace();
				const dryRun = action === "gc --dry-run";
				if (!dryRun && action !== "gc") throw new Error("Usage: /omni gc [--dry-run]");
				if (!dryRun && !ctx.isIdle()) throw new Error("Wait for the current OMP turn before collecting worktrees");
				const result = await collect({ dryRun });
				ctx.ui.notify([gcSummary(result, dryRun), ...result.notes].join("\n"));
				return;
			}
			if (/^(scope|verify|policy|diff|merge|discard|cleanup)(\s|$)/.test(action)) {
				trustedWorkspace();
				if (!ctx.isIdle() && !action.startsWith("diff ")) throw new Error("Wait for the current OMP turn before changing worktrees");
				ctx.ui.notify(await control(ctx.cwd, action, AbortSignal.timeout(360_000)));
				return;
			}
			const signal = AbortSignal.timeout(action === "doctor" ? 45_000 : 15_000);
			if (action === "usage") {
				const { limits, notes } = await usageReport(signal);
				const lines = limits.map(l => `${l.label}: ${((l.amount.remainingFraction ?? 0) * 100).toFixed(1)}% left${l.window?.resetsAt ? ` until ${new Date(l.window.resetsAt).toLocaleString()}` : ""}`);
				ctx.ui.notify([...lines, ...notes ?? []].join("\n"));
				return;
			}
			if (action === "doctor") {
				trustedWorkspace();
				const outcomes = await Promise.allSettled([
					(async () => {
						const host = await localHost(signal);
						return (await routeFor(await planRoute(roster.catalog.get("agy"), undefined, signal), host, signal)).model;
					})(),
					checkContainer(signal).then(async () => `image ready · Mac Claude Code subscription via Omnigent · ${await sandboxVersions(signal)}`),
				]);
				ctx.ui.notify([`${manifest.name} ${manifest.version} · ${roster.catalog.models.length} models`, ...roster.notes, ...outcomes.map((r, i) =>
					`${i ? "Claude · Apple Container" : "agy · macOS"}: ${r.status === "fulfilled" ? r.value : r.reason}`)].join("\n"));
				return;
			}
			if (action && action !== "status") throw new Error("Unknown Omnigent command. Use /omni help.");
			trustedWorkspace();
			const fleet = [...new Set(owners.values())].filter(site => site === owner || site.parent === owner)
				.flatMap(site => [...site.workers.values()].flatMap(w => w.journal ? [{ journal: w.journal, busy: w.busy, agent: site.agent, link: w.link }] : []));
			const saved = new Store(realpathSync(ctx.cwd), ctx.sessionManager.getSessionId()).load();
			if (saved && !fleet.some(w => w.journal.binding.id === saved.binding.id)) fleet.push({ journal: saved, busy: false, agent: owner.agent, link: undefined });
			const rows = await Promise.all(fleet.map(async ({ journal: { binding, last, pending }, busy, agent, link }) => {
				const vm = binding.route.harness === "claude-native";
				const state = vm ? undefined : await snapshot(binding.id, signal).catch(() => undefined);
				const selected = [binding.route.model, binding.route.effort].filter(Boolean).join(" · ");
				const observed = [state?.llm_model || last?.observed || "not reported", last?.effort].filter(Boolean).join(" · ");
				const unresolved = pending && !busy;
				const context = state?.last_total_tokens != null && state.context_window
					? ` · last context: ${state.last_total_tokens.toLocaleString()} / ${state.context_window.toLocaleString()}` : "";
				const url = link ?? (vm ? undefined : dashboard(binding.id));
				const status = state?.pending_elicitations?.length || state?.blocked_on ? "review native approval" : state?.status ?? (busy ? "working" : "offline");
				return `${agent ? `${agent}: ` : ""}${selected} · ${status}${unresolved ? " · unconfirmed" : ""} · observed: ${observed}${context}${url ? `\n${url}` : ""}`;
			}));
			const status = await control(ctx.cwd, "status", signal).catch(error => `No worktree status: ${error.message}`);
			const session = snapshotSession(ctx);
			const target = session && selectedTarget(ctx.cwd, session);
			ctx.ui.notify([status, target && `Integration target · ${target.path} · /omni target status`, ...rows].filter(Boolean).join("\n"));
		},
	});
}
