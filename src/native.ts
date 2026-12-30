import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { assertTransport, request, snapshot, type Route, type Snapshot } from "./api";
import { coordinationNames } from "./bridge";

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
		? ["--settings", JSON.stringify({ trustedWorkspaces: [workspace] }), "--mode", readOnly ? "plan" : "accept-edits"]
		: ["--setting-sources", "user", "--permission-mode", readOnly ? "default" : "auto", "--strict-mcp-config",
			"--add-dir", "/attachments", "--allowedTools", claudeCoordination, ...(readOnly ? ["--tools", "Read,Glob,Grep"] : [])];
	const body = new FormData();
	body.set("metadata", JSON.stringify({ host_id: host, workspace, terminal_launch_args, ...selection(route) }));
	const archive = new Bun.Archive({ "config.yaml": JSON.stringify(spec) }, { compress: "gzip" });
	body.set("bundle", await archive.blob(), "agent.tar.gz");
	const response = await request("/sessions", signal, { method: "POST", body });
	const { session_id: id } = await response.json() as { session_id?: string };
	if (!id || !/^[a-f0-9]{32}$/.test(id)) throw new Error("Omnigent returned an invalid session ID");
	return { id, workspace, host, url, route };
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
export async function prepare(binding: Binding, route: Route, signal: AbortSignal, expectedExternal?: string): Promise<Binding> {
	const { id } = binding;
	assertTransport(binding.route.harness, binding.workspace);
	if (route.harness !== binding.route.harness) throw new Error("Cross-harness switches need a fresh binding");
	let state = await snapshot(id, signal);
	assertOwner(binding, state, expectedExternal);
	if (state.pending_inputs?.length || state.pending_elicitations?.length || state.blocked_on || state.status === "running" || state.status === "waiting") {
		throw new Error("Omnigent has unfinished work. Resolve it in the dashboard first.");
	}
	const changing = route.model !== state.model_override || route.effort !== (state.reasoning_effort ?? undefined);
	const external = state.external_session_id;
	if (changing) {
		if (state.status !== "idle" || !external || state.background_work_running || state.background_task_count) {
			throw new Error("Only an idle, resumable native session can change model or effort");
		}
		if (state.runner_online) await stopIdle(binding, signal, state);
		const patched = await request(`/sessions/${id}`, signal, {
			method: "PATCH", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ silent: true, ...selection(route) }),
		});
		await patched.body?.cancel();
	}
	if (!state.runner_online || changing) {
		await event(id, "retry_session", signal);
		state = await snapshot(id, signal);
		assertOwner(binding, state, external);
		if (state.model_override !== route.model || (state.reasoning_effort ?? undefined) !== route.effort) {
			throw new Error("Omnigent did not retain the requested launch selection");
		}
	}
	return { ...binding, route };
}
