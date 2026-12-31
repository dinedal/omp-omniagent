import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { api, assertTransport, dashboard, request, snapshot, type Route, type Snapshot } from "./api";
import { coordinationNames } from "./bridge";
import { nativeEnv, omnigentPython } from "./pickers";

const run = promisify(execFile);

const claudeCoordination = coordinationNames.map(name => `mcp__omnigent__omp__${name}`).join(",");

export interface Binding {
	id: string;
	host: string;
	workspace: string;
	route: Route;
	url: string;
}

function selection(route: Route) {
	return { model_override: route.model, reasoning_effort: route.effort };
}

// Omnigent snapshots MCP tools at startup. Keep the common static operations
// in that snapshot; the full CLI runs in the same checkout. A stdio server
// belongs to the worker, never to the Mac coordination endpoint.
function reaServer(guest: boolean) {
	const path = guest ? "/opt/rea/bin:/opt/rea/jdk/bin:/usr/local/bin:/usr/bin:/bin" :
		`${homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
	const rea = guest ? "/usr/local/bin/rea" : Bun.which("rea", { PATH: path });
	if (!rea) return;
	// Use env as the executable: an MCP `env` override opts into inheriting
	// the Omnigent process environment rather than the SDK's small allowlist.
	return { type: "mcp", command: "/usr/bin/env", args: [`PATH=${path}`, "REA_ANALYSIS_PROVIDER=ghidra", rea, "mcp"],
		tools: ["binary_session", "open_binary", "close_binary", "list_procedures", "analyze_function", "batch_decompile",
			"inspect_analysis_view", "inspect_managed_artifact", "inspect_android_package", "inspect_apktool_client", "inspect_wasm_artifact"] };
}

function agyArgs(workspace: string, mode: "auto" | "plan" | "accept-edits") {
	return ["--settings", JSON.stringify({ trustedWorkspaces: [workspace] }), "--mode", mode];
}

// On macOS a single unrelated non-UTF-8 argv can make `pgrep -f` exit 3.
// Omnigent then loses the agy RPC reader (including approvals) while its TUI
// keeps working. Forward only LC_ALL to this runner, never the shared daemon.
// Omnigent normalizes the terminal pane itself back to UTF-8.
async function startAgy(binding: Binding, fresh: boolean, signal: AbortSignal) {
	const { id, host, workspace } = binding;
	const python = omnigentPython();
	const args = ["-I", join(import.meta.dir, "agy_runner.py"), new URL(api).origin, host, id, workspace, fresh ? "fresh" : "resume"];
	const env = { ...nativeEnv(), LC_ALL: "C", OMNIGENT_SESSION_ENV_PASSTHROUGH: "LC_ALL" };
	const { stderr } = await run(python, args, { env, cwd: "/", signal, timeout: 100_000 }).catch(() => {
		signal.throwIfAborted();
		throw new Error(`Could not bind the local AGY runner. Check omni host status and ${dashboard(id)}. No prompt sent.`);
	});
	if (stderr.includes("OMNIGENT_SESSION_ENV_PASSTHROUGH")) {
		throw new Error(`Omnigent did not receive the AGY reader environment. Check the local CLI and daemon versions at ${dashboard(id)}. No prompt sent.`);
	}
}

export async function launch(options: Omit<Binding, "id"> & { rea?: boolean }, signal: AbortSignal, readOnly = false): Promise<Binding> {
	const { workspace, host, url, route } = options;
	assertTransport(route.harness, workspace);
	if (!isAbsolute(workspace)) throw new Error("An absolute OMP workspace is required");
	const spec = {
		spec_version: 1,
		name: `omp-${route.harness}`,
		executor: { type: "omnigent", config: { harness: route.harness } },
		os_env: { type: "caller_process", cwd: "." },
		tools: { omp: { type: "mcp", url }, rea: options.rea && !readOnly ? reaServer(route.harness === "claude-native") : undefined },
	};
	// Claude plan mode blocks even the allowlisted brief. Side sessions get a
	// read-only VM mount and read tools only, not an interactive planning flow.
	const terminal_launch_args = route.harness === "antigravity-native"
		? agyArgs(workspace, readOnly ? "plan" : "auto")
		: ["--setting-sources", "user", "--permission-mode", readOnly ? "default" : "auto", "--strict-mcp-config",
			"--add-dir", "/attachments", "--allowedTools", claudeCoordination, ...(readOnly ? ["--tools", "Read,Glob,Grep"] : [])];
	const body = new FormData();
	// Supplying host_id starts a runner immediately, before the per-session
	// environment handoff. Follow the native CLI's create-then-bind path for AGY.
	const agy = route.harness === "antigravity-native";
	const target = agy ? { labels: { "omnigent.ui": "terminal", "omnigent.wrapper": "antigravity-native-ui" } } : { host_id: host, workspace };
	body.set("metadata", JSON.stringify({ ...target, terminal_launch_args, ...selection(route) }));
	const archive = new Bun.Archive({ "config.yaml": JSON.stringify(spec) }, { compress: "gzip" });
	body.set("bundle", await archive.blob(), "agent.tar.gz");
	const response = await request("/sessions", signal, { method: "POST", body });
	const { session_id: id } = await response.json() as { session_id?: string };
	if (!id || !/^[a-f0-9]{32}$/.test(id)) throw new Error("Omnigent returned an invalid session ID");
	const binding = { id, workspace, host, url, route };
	if (agy) {
		try {
			await startAgy(binding, true, signal);
			assertOwner(binding, await snapshot(id, signal));
		} catch (error) {
			// A bind timeout can leave the newly created runner online before
			// the worker has a journal to clean it up. No input has been sent.
			try { await stopIdle(binding, AbortSignal.timeout(16_000)); }
			catch { throw new Error(`AGY startup failed. No prompt sent; check runner state at ${dashboard(id)}.`, { cause: error }); }
			throw error;
		}
	}
	return binding;
}

export function assertOwner(binding: Binding, state: Snapshot, external?: string) {
	if (state.id !== binding.id || state.host_id !== binding.host || state.workspace !== binding.workspace || state.harness !== binding.route.harness) {
		throw new Error("The Omnigent session does not belong to this workspace and harness");
	}
	if (state.archived) throw new Error("Omnigent session is archived. Unarchive it in Omnigent or start a new OMP session.");
	if (external && external !== state.external_session_id) throw new Error("The native conversation changed; inspect the dashboard before /omni detach");
}

// Compaction uses private one-shot runners, sometimes several in parallel.
// Keep their transcripts, but don't leave a fleet of idle CLIs behind.
export async function archiveSummary(binding: Binding, external: string) {
	const signal = AbortSignal.timeout(4_000);
	const state = await snapshot(binding.id, signal);
	assertOwner(binding, state, external);
	if (state.status !== "idle" || state.pending_inputs?.length || state.pending_elicitations?.length ||
		state.blocked_on || state.background_work_running || state.background_task_count || state.terminal_pending) {
		throw new Error("Summary session has unfinished work");
	}
	const response = await request(`/sessions/${binding.id}`, signal, { method: "PATCH",
		headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived: true, delete_worktree: false }) });
	await response.body?.cancel();
}

async function event(id: string, type: "stop_session" | "retry_session", signal: AbortSignal) {
	const response = await request(`/sessions/${id}/events`, signal, {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, data: {} }),
	});
	const result = await response.json() as { queued?: boolean };
	if (result.queued) throw new Error("Omnigent has queued work. Inspect the dashboard before sending another prompt.");
}

export async function stopIdle(binding: Binding, signal: AbortSignal, known?: Snapshot) {
	const state = known ?? await snapshot(binding.id, signal);
	assertOwner(binding, state);
	if (state.status !== "idle" || state.pending_elicitations?.length || state.pending_inputs?.length ||
		state.blocked_on || state.background_task_count || state.background_work_running) {
		throw new Error("Native worker has unfinished work; changes remain isolated");
	}
	if (!state.runner_online) return;
	await event(binding.id, "stop_session", signal);
	const until = Date.now() + 12_000;
	while ((await snapshot(binding.id, signal)).runner_online) {
		if (Date.now() >= until) throw new Error("The native runner did not stop; changes remain isolated");
		await delay(250, undefined, { signal });
	}
}

// Omnigent 0.27's interactive Claude /model writes ~/.claude/settings.json.
// Instead restart only our idle runner, resuming the same native conversation with launch-time flags.
export async function prepare(binding: Binding, route: Route, signal: AbortSignal, expectedExternal?: string, readOnly = false): Promise<Binding> {
	const { id } = binding;
	assertTransport(binding.route.harness, binding.workspace);
	if (route.harness !== binding.route.harness) throw new Error("Cross-harness switches need a fresh binding");
	let state = await snapshot(id, signal);
	assertOwner(binding, state, expectedExternal);
	if (state.pending_inputs?.length || state.pending_elicitations?.length || state.blocked_on || state.status === "running" || state.status === "waiting") {
		throw new Error("Omnigent has unfinished work. Resolve it in the dashboard first.");
	}
	// Upgrade only our own previous default. Don't replace a dashboard operator's
	// custom flags, weaken a saved plan, or restart work awaiting reconciliation.
	let terminal_launch_args: string[] | undefined;
	if (route.harness === "antigravity-native") {
		const desired = agyArgs(binding.workspace, readOnly ? "plan" : "auto");
		if (!isDeepStrictEqual(state.terminal_launch_args, desired)) {
			if (!isDeepStrictEqual(state.terminal_launch_args, agyArgs(binding.workspace, "accept-edits")) &&
				!(readOnly && isDeepStrictEqual(state.terminal_launch_args, agyArgs(binding.workspace, "auto")))) {
				throw new Error("The saved AGY launch settings differ from this role. Inspect the native session or start a new worker.");
			}
			terminal_launch_args = desired;
		}
	}
	const changing = !!terminal_launch_args || route.model !== state.model_override || route.effort !== (state.reasoning_effort ?? undefined);
	const external = state.external_session_id;
	if (changing) {
		if (state.status !== "idle" || !external || state.background_work_running || state.background_task_count) {
			throw new Error("Only an idle, resumable native session can change launch settings");
		}
		if (state.runner_online) await stopIdle(binding, signal, state);
		const patched = await request(`/sessions/${id}`, signal, {
			method: "PATCH", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ silent: true, ...selection(route), terminal_launch_args }),
		});
		await patched.body?.cancel();
	}
	if (!state.runner_online || changing) {
		if (route.harness === "antigravity-native") await startAgy(binding, false, signal);
		else await event(id, "retry_session", signal);
		state = await snapshot(id, signal);
		assertOwner(binding, state, external);
		if (state.model_override !== route.model || (state.reasoning_effort ?? undefined) !== route.effort ||
			terminal_launch_args && !isDeepStrictEqual(state.terminal_launch_args, terminal_launch_args)) {
			throw new Error("Omnigent did not retain the requested launch selection");
		}
	}
	return { ...binding, route };
}
