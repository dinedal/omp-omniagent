import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { request, type Route } from "./api";
import type { Pick } from "./pickers";
import { claudeQuota, quota, requireAgySubscription, type Quota } from "./quota";

type Depth = NonNullable<SimpleStreamOptions["reasoning"]>;
type Ceiling = Depth | "off";
export interface Profile {
	id: string;
	name: string;
	levels: string[];
	level?: string;
	target: string;
	pin: boolean;
	fallback?: string;
}

function profile(id: string, pick: Pick, pin = false): Profile {
	const low = ["helium", "haiku", "sonnet"].includes(pick.family);
	const preferred = low ? "low" : "medium";
	const harness = pick.model.startsWith("gemini-") ? "Antigravity" : "Claude Code";
	return { id, target: pick.model, pin, name: `${harness} · ${pick.label}${pin ? " (pinned)" : ""}`,
		levels: pick.levels, level: pick.levels.includes(preferred) ? preferred : pick.levels[0] };
}

function providerModel({ id, name, levels, level }: Profile): ProviderModelConfig {
	return {
		id, name, reasoning: !!level,
		thinking: level ? { mode: "effort", efforts: levels as Depth[], defaultLevel: level as Depth, requiresEffort: true } : undefined,
		input: ["text", "image"], contextWindow: 128_000, maxTokens: 16_384,
		// Native subscriptions report actual usage after the turn, not estimated API prices.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

// OMP caps a child at the spawning parent's effort, but a model requiring
// effort always keeps its lowest native level. Picker levels are sorted.
function available({ levels }: Profile, ceiling?: Ceiling) {
	if (!ceiling || !levels.length) return levels;
	const ladder: readonly string[] = THINKING_EFFORTS;
	const max = ladder.indexOf(ceiling);
	const above = levels.findIndex(level => ladder.indexOf(level) > max);
	return above < 0 ? levels : levels.slice(0, Math.max(1, above));
}

export const launchHelp = "Delegate with task: tasks[].agent = omni-<name>[:effort][@ref]. Never start nested omp or change the parent model. Use repository-relative paths. By default workers see committed HEAD. For isolated integration use omni_target --action create once, then ordinary tasks, wait and agent://Name corrections. Automatic snapshots and returns there; no refs or patch handling. Without a target, @ref from omni_snapshot is manual export only. Wait instead of duplicating a running assignment.";

export function workerHelp(agent: string) {
	return `Change only ${agent}: write agent://${agent}/model with an agent kind + optional effort, or agent://${agent}/effort with a level. Applies on its next native turn; no prompt sent.`;
}

// Only the routing policy is fixed. No alias may resurrect an absent native model.
export function catalogFor(gemini: Pick[], claude: Pick[]) {
	const entries = new Map<string, Profile>();
	const neon = gemini.find(p => p.family === "neon");
	const opus = claude.find(p => p.model === "claude-opus-5-6");
	if (neon) entries.set("agy", profile("agy", neon));
	if (opus) entries.set("claude", profile("claude", opus, !opus.primary));
	if (neon && opus) {
		const levels = neon.levels.filter(level => opus.levels.includes(level));
		if (levels.length) entries.set("auto", { ...profile("auto", { ...neon, levels }, !opus.primary),
			name: `${neon.label} → ${opus.label} on quota exhaustion`, fallback: opus.model });
	}
	for (const pick of [...gemini, ...claude]) {
		if (!pick.primary) continue;
		const taken = ["agy", "auto", "claude"].includes(pick.family) || entries.has(pick.family);
		const id = taken ? pick.model : pick.family;
		entries.set(id, profile(id, pick, id === "fable"));
	}
	for (const pick of claude) {
		// The picker includes older versions in its overflow menu. Ignore the
		// optional date for the short name, never for the native launch ID.
		const version = pick.model.slice(`claude-${pick.family}-`.length).replace(/-\d{8}$/, "");
		const short = pick.family + version.replaceAll("-", "");
		const id = entries.has(short) ? pick.model.slice("claude-".length) : short;
		if (!entries.has(id)) entries.set(id, profile(id, pick, true));
	}
	const profiles = [...entries.values()];
	function get(id: string) {
		const entry = entries.get(id);
		if (!entry) throw new Error(`Unknown Omnigent model: ${id}. Check /omni models or /omni refresh.`);
		return entry;
	}
	// OMP's task tool and agent://.../model accept agent kinds, not provider IDs.
	function selector(value: string, ceiling?: Ceiling) {
		const [name, effort, extra] = value.trim().toLowerCase().replace(/^(?:omni-|omnigent\/)/, "").split(":");
		const id = name === "open56" ? "opus56" : name;
		const entry = entries.get(id);
		if (!entry) return;
		const role = `omni-${id}`;
		if (extra !== undefined || effort !== undefined && !entry.levels.includes(effort)) {
			if (!entry.level) throw new Error(`${role} has no adjustable effort. Use ${role} without a suffix.`);
			throw new Error(`Use ${role}:<effort>. Supported: ${entry.levels.join(", ")}. Default: ${entry.level}.`);
		}
		if (effort && ceiling) {
			const allowed = available(entry, ceiling);
			if (!allowed.includes(effort)) {
				throw new Error(`${role}:${effort} would run at ${allowed.at(-1)}. OMP inherited a ${ceiling} ceiling (task.capEffortAtParent). Use ${role}:${allowed.at(-1)} or ask the user to set /effort ${effort} on the parent before spawning a new worker. Existing workers keep their original ceiling.`);
			}
		}
		return { id, role, effort, level: (effort ?? entry.level ?? "off") as Depth | "off", canonical: effort ? `${role}:${effort}` : role };
	}
	function taskAgent(task: { agent?: string; model?: string; effort?: string; isolated?: boolean }, isolated = false, ceiling?: Ceiling) {
		const name = typeof task?.agent === "string" ? task.agent.trim() : "";
		const explicit = /^(omni-|omnigent\/)/i.test(name);
		const choice = explicit || /^(carbon|fable|opus\d+|open56)(:|$)/i.test(name) ? selector(name, ceiling) : undefined;
		if (explicit && !choice) throw new Error("Unknown Omni worker. Call omni_transcript({}) for available tasks[].agent names and efforts, or /omni refresh.");
		if (!choice && !/^omnigent\//.test(task?.model ?? "")) return;
		if (isolated || task.isolated) throw new Error("Omni already uses private checkouts. Remove nested task isolation.");
		if (choice && (task.model || task.effort)) {
			const requested = task.effort ? selector(`${choice.role}:${task.effort}`) : choice;
			throw new Error(`Use tasks[].agent = "${requested?.canonical}" without separate model or effort fields.`);
		}
		// A provider override on another role participates in isolation, but its agent kind belongs to OMP.
		return choice?.canonical ?? null;
	}

	function effortFor(id: string, effort: string, ceiling?: Ceiling) {
		const level = effort.trim().toLowerCase();
		if (level === "auto") return level;
		const choice = selector(`${id}:${level}`, ceiling);
		if (!choice) throw new Error(`No longer available: ${id}. Choose another worker model.`);
		return choice.level;
	}
	function help(ceiling?: Ceiling) {
		const example = profiles[0];
		return [
			launchHelp,
			ceiling && `OMP parent ceiling for new workers: ${ceiling} (task.capEffortAtParent). Only available efforts are listed. Existing workers keep their launch ceiling.`,
			example && `Example: task({i:"Checking package name",context:"Read-only",tasks:[{name:"Writer",agent:"omni-${example.id}",task:"Report the package name in package.json",solutionSpace:"One file, no edits"}]})`,
			"Use wait. Native approval wakes the parent: ask the user to review the linked terminal. Keep input files outside .git. Never resend an unconfirmed task.",
			...profiles.map(m => {
				const levels = available(m, ceiling);
				const level = m.level && levels.includes(m.level) ? m.level : levels.at(-1);
				return `omni-${m.id} · ${m.name} · ${level ? `default ${level} · ${levels.join(", ")}` : "no effort control"}`;
			}),
			!profiles.length && "No native models found. Sign in to agy or Claude Code and run /omni refresh.",
			workerHelp("Writer"),
			'Use omni_transcript({agent:"Writer"}) for selected vs. native route. Write to agent://Writer when idle. After confirmed interruption, inspect first and use omni_resume({agent:"Writer"}) before a new follow-up.',
		].filter(Boolean).join("\n");
	}
	return { profiles, models: profiles.map(providerModel), get, selector, taskAgent, effortFor, help };
}

export function select(entry: Profile, effort: string | undefined, geminiQuota: Quota) {
	const level = effort === "minimal" || effort === "off" ? (entry.level && "low") : effort ?? entry.level;
	if (level && !entry.levels.includes(level)) throw new Error(`${entry.name} does not offer ${level} effort`);
	let target = entry.target;
	if (entry.fallback) {
		if (geminiQuota.available === undefined) throw new Error("Cannot determine Gemini quota. Choose agy or claude explicitly.");
		if (!geminiQuota.available) target = entry.fallback;
	}
	if (target.startsWith("gemini-") && geminiQuota.available === false) {
		throw new Error("Gemini subscription quota exhausted. Select a Claude Code worker instead.");
	}
	return { target, level, pin: entry.pin && target.startsWith("claude-") };
}

export async function planRoute(entry: Profile, effort: string | undefined, signal: AbortSignal) {
	const probe = entry.target.startsWith("gemini-") ? await quota(signal) : { windows: [] };
	const choice = select(entry, effort, probe);
	const harness: Route["harness"] = choice.target.startsWith("gemini-") ? "antigravity-native" : "claude-native";
	return { ...choice, harness };
}

export async function routeFor({ target, level, pin }: ReturnType<typeof select>, host: string, signal: AbortSignal): Promise<Route> {
	if (target.startsWith("gemini-")) {
		await requireAgySubscription(signal);
		return { harness: "antigravity-native", model: `${target}-${level}` };
	}
	if ((await claudeQuota()).available === false) throw new Error("Claude Code subscription quota exhausted");
	const response = await request(`/hosts/${encodeURIComponent(host)}/harnesses/claude-native/model-options`, signal);
	const { models } = await response.json() as { models: { id: string; model: string; source?: { kind: string } }[] };
	// The guest advertises one subscription row per family, not the overflow
	// menu. For a pin the live guest composer must confirm the exact ID too.
	const match = models.some(row => row.source?.kind === "subscription" &&
		(row.model === target || pin && target.startsWith(`claude-${row.id}-`) && row.model.startsWith(`claude-${row.id}-`)));
	if (!match) throw new Error(`No subscription-backed ${target} on this host`);
	return { harness: "claude-native", model: target, effort: level };
}
