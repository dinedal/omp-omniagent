import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { guest } from "./container";
import { agyProbe } from "./pickers";
import { dirname, join } from "node:path";
import { savePrivate, stateRoot } from "./store";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { UsageProvider, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { isProjectTrusted } from "@oh-my-pi/pi-utils/project-trust";

const run = promisify(execFile);
interface Window {
	name: "5h" | "weekly";
	remaining: number;
	resetAt?: number;
}
export interface Quota {
	available?: boolean;
	windows: Window[];
	reason?: string;
}

function availability(windows: Window[]): Quota {
	const missing = ["5h", "weekly"].filter(name => !windows.some(w => w.name === name));
	const available = windows.some(w => w.remaining === 0) ? false : missing.length ? undefined : true;
	return { windows, available, reason: missing.length ? `Unknown: ${missing.join(" and ")}` : undefined };
}

export function geminiUsage(raw: string, now = Date.now()): Quota {
	const report = JSON.parse(raw);
	const groups = report.command?.data?.groups;
	if (report.status !== "SUCCESS" || !Array.isArray(groups)) return { windows: [], reason: "agy usage unavailable" };
	// agy's Claude/GPT bucket is not a Claude Code subscription.
	const buckets = groups.find(group => group?.name === "Gemini Models")?.buckets;
	const windows: Window[] = [];
	if (Array.isArray(buckets)) for (const bucket of buckets) {
		const name = bucket?.window;
		const remaining = bucket?.remaining_fraction;
		if (name !== "5h" && name !== "weekly") continue;
		if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
		const resetAt = bucket.reset_time ? Date.parse(bucket.reset_time) : undefined;
		if (resetAt !== undefined && (!Number.isFinite(resetAt) || resetAt <= now)) continue;
		windows.push({ name, remaining, resetAt });
	}
	return availability(windows);
}

let cached: { until: number; value: Quota } | undefined;
let inflight: Promise<Quota> | undefined;

export async function quota(signal?: AbortSignal) {
	signal?.throwIfAborted();
	if (!isProjectTrusted()) return { windows: [], reason: "agy usage disabled in untrusted projects" };
	if (cached && cached.until > Date.now()) return cached.value;
	// Share one bounded CLI probe between simultaneous task spawns. Cancellation of
	// one worker must not cancel a different worker's probe.
	inflight ??= agyProbe(["usage", "--json"], { timeout: 8_000, maxBuffer: 256 * 1024 })
		.then(stdout => geminiUsage(stdout))
		.catch((): Quota => ({ windows: [], reason: "Could not read agy usage --json" }))
		.then(value => {
			const ttl = value.available === undefined ? 3_000 : 20_000;
			const until = Math.min(Date.now() + ttl, ...value.windows.map(w => w.resetAt ?? Infinity));
			cached = { value, until };
			return value;
		}).finally(() => { inflight = undefined; });
	const value = await inflight;
	signal?.throwIfAborted();
	return value;
}

// Use the launcher's credential resolver directly. Its full launch check also
// runs an unguarded `agy models` for a login warning. Never pass a key to OMP.
let checkingLaunch: Promise<string> | undefined;
async function agyMode() {
	const cli = Bun.which("omni") ?? Bun.which("omnigent");
	if (!cli) throw new Error("Omnigent CLI not found on PATH");
	const python = join(dirname(await realpath(cli)), "python");
	const probe = `from omnigent.harnesses.antigravity_native.credentials import resolve_antigravity_credentials
print("subscription" if resolve_antigravity_credentials() is None else "api-key")`;
	try {
		const { stdout } = await run(python, ["-I", "-c", probe], { timeout: 10_000, maxBuffer: 32 * 1024 });
		return stdout.trim();
	} catch {
		throw new Error("Cannot confirm agy subscription mode. Check the local Omnigent Python environment and omni setup.");
	}
}

export async function requireAgySubscription(signal: AbortSignal) {
	signal.throwIfAborted();
	checkingLaunch ??= agyMode().finally(() => { checkingLaunch = undefined; });
	const mode = await checkingLaunch;
	signal.throwIfAborted();
	if (mode !== "subscription") throw new Error("Omnigent would override the agy login. Disable its Gemini API or gateway route first.");
}

const maxAge = 5 * 60_000;
const claudeCache = () => join(stateRoot(), "claude-limits");

async function readStatus(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		const age = Date.now() - stat.mtimeMs;
		if (!stat.isFile() || stat.size > 256 * 1024 || age < -1000 || age > maxAge) return;
		return { data: JSON.parse(await file.readFile("utf8")), timestamp: stat.mtimeMs };
	} finally {
		await file.close();
	}
}

interface Limits {
	five_hour?: { used_percentage?: number; resets_at?: number };
	seven_day?: { used_percentage?: number; resets_at?: number };
}

function windowsFor(limits?: Limits) {
	const windows: Window[] = [];
	for (const [key, name] of [["five_hour", "5h"], ["seven_day", "weekly"]] as const) {
		const limit = limits?.[key];
		const used = limit?.used_percentage;
		if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) continue;
		const resetAt = limit?.resets_at == null ? undefined : limit.resets_at * 1000;
		if (resetAt !== undefined && (!Number.isFinite(resetAt) || resetAt <= Date.now())) continue;
		windows.push({ name, remaining: (100 - used) / 100, resetAt });
	}
	return windows;
}

export function recordLimits(data: { session_id: string; rate_limits?: Limits; effort?: { level?: string } }, external: string) {
	if (data.session_id !== external) return;
	savePrivate(claudeCache(), { timestamp: Date.now(), windows: windowsFor(data.rate_limits) });
	const level = data.effort?.level;
	return typeof level === "string" && /^(low|medium|high|xhigh|max)$/.test(level) ? level : undefined;
}

function claudeStatusFile(id: string) {
	const digest = createHash("sha256").update(id).digest("hex").slice(0, 32);
	return `/tmp/omnigent-${process.getuid?.()}/claude-native/${digest}/context_raw.json`;
}

// The picker doesn't enumerate older versions. Require the live Claude
// composer itself to confirm a version pin before it receives any assignment.
export async function requireClaudePin(job: string, id: string, model: string, signal: AbortSignal) {
	const { stdout } = await guest(job, ["sh", "-ec", `
		for i in $(seq 1 100); do
			if test -f "$1" && test ! -L "$1" && test "$(stat -c %s "$1")" -le 262144 &&
				jq -e --arg pin "$2" '.model.id == $pin or .model.id == ($pin + "[1m]")' "$1" >/dev/null 2>&1; then
				printf confirmed
				break
			fi
			sleep .25
		done`, "sh", claudeStatusFile(id), model], signal);
	if (stdout !== "confirmed") throw new Error(`Claude Code did not confirm ${model}. No prompt sent; no fallback.`);
}

// Read only the current VM's matching statusLine. No host session directories.
export async function observeClaude(job: string, id: string, external: string) {
	if (!/^[0-9a-f]{32}$/.test(id) || !external) return;
	const file = claudeStatusFile(id);
	try {
		const result = await guest(job, ["sh", "-ec", `test -f "$1" && test ! -L "$1" && test "$(stat -c %s "$1")" -le 262144
			test "$(($(date +%s) - $(stat -c %Y "$1")))" -lt 300
			exec jq -c '{session_id,rate_limits,effort}' "$1"`, "sh", file], AbortSignal.timeout(3000));
		return recordLimits(JSON.parse(result.stdout), external);
	} catch {
		// Status capture is optional and independent of a successful coding turn.
		return;
	}
}

export async function claudeQuota(): Promise<Quota> {
	const path = process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	try {
		const status = await readStatus(path || claudeCache());
		if (!status) return { windows: [], reason: "Stale or invalid Claude Code status-line snapshot" };
		if (path) return availability(windowsFor(status.data.rate_limits));
		const { timestamp, windows } = status.data;
		if (!Array.isArray(windows) || !Number.isFinite(timestamp) || Date.now() - timestamp > maxAge) {
			return { windows: [], reason: "Stale Claude Code limits" };
		}
		return availability(windows.filter(w => !w.resetAt || w.resetAt > Date.now()));
	} catch {
		return { windows: [], reason: path ? "Unreadable Claude Code status-line snapshot" : "No recent native Claude Code status yet" };
	}
}

export async function usageReport(signal?: AbortSignal): Promise<UsageReport> {
	const [agy, claude] = await Promise.all([quota(signal), claudeQuota()]);
	const limits: UsageLimit[] = [];
	const notes: string[] = [];
	for (const [group, label, state] of [["agy", "Gemini", agy], ["claude", "Claude Code", claude]] as const) {
		if (state.reason) notes.push(`${label}: ${state.reason}`);
		for (const { name, remaining, resetAt } of state.windows) {
			const window = name === "5h" ? "5h" : "7d";
			limits.push({
				id: `${group}-${window}`, label: `${label} ${window}`,
				scope: { provider: "omnigent", shared: true, sharedGroup: group, windowId: window },
				window: { id: window, label: window, resetsAt: resetAt },
				amount: { unit: "percent", usedFraction: 1 - remaining, remainingFraction: remaining },
				status: remaining === 0 ? "exhausted" : remaining < 0.1 ? "warning" : "ok",
			});
		}
	}
	return { provider: "omnigent", fetchedAt: Date.now(), limits, notes };
}

export const usageProvider: UsageProvider = {
	id: "omnigent", minRefreshIntervalMs: 20_000, onDemandOnly: true, retainLastGoodOnFailure: false,
	fetchUsage: params => usageReport(params.signal),
};
