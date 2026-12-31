import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import { isProjectTrusted } from "@oh-my-pi/pi-utils/project-trust";

export const api = "http://127.0.0.1:6767/v1";
export type Harness = "antigravity-native" | "claude-native";
interface Guest { port: number; hostname: string; workspace: string; ended: AbortSignal }
const guest = new AsyncLocalStorage<Guest>();

// One process may drive several guests and the Mac host concurrently. Never
// change a process-global endpoint or fall back when one tunnel goes away.
export function inGuest<T>(connection: Guest, operation: () => Promise<T>) {
	if (!Number.isInteger(connection.port) || connection.port < 1024 || connection.port > 65535 || connection.port === 6767) {
		throw new Error("Invalid guest dashboard port");
	}
	return guest.run(connection, operation);
}

export function assertTransport(harness: Harness, workspace: string) {
	const vm = guest.getStore();
	if (harness === "claude-native" ? !vm || vm.workspace !== workspace : !!vm) {
		throw new Error("Claude requires its own Apple Container and agy requires its native Mac checkout");
	}
	vm?.ended.throwIfAborted();
}

function origin() {
	const vm = guest.getStore();
	return vm ? `http://127.0.0.1:${vm.port}/v1` : api;
}

export function trustedWorkspace() {
	if (!isProjectTrusted()) throw new Error("Omnigent requires a trusted OMP workspace. Native CLIs can load project configuration.");
}
export interface Route {
	harness: Harness;
	model: string;
	effort?: string;
}

export class HttpError extends Error {
	constructor(readonly status: number, code?: string) {
		// Omnigent validation details can echo the entire agent bundle, including the MCP capability.
		super(`Omnigent returned HTTP ${status}${code && /^[\w.-]{1,64}$/.test(code) ? ` (${code})` : ""}`);
	}
}

export async function request(path: string, signal: AbortSignal, init?: RequestInit): Promise<Response> {
	if (!path.startsWith("/")) throw new Error("Expected an Omnigent API path");
	const ended = guest.getStore()?.ended;
	if (ended) signal = AbortSignal.any([signal, ended]);
	signal.throwIfAborted();
	const response = await fetch(origin() + path, { ...init, signal, redirect: "error" });
	if (!response.ok) {
		const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
		throw new HttpError(response.status, body?.error?.code);
	}
	return response;
}

export async function localHost(signal: AbortSignal) {
	// Native CLIs can load their own project plugins and settings. Never
	// translate --untrusted-project into an agy trustedWorkspaces entry.
	trustedWorkspace();
	const data = await (await request("/hosts", signal)).json() as {
		hosts: { host_id: string; name: string; status: string }[];
	};
	const name = guest.getStore()?.hostname ?? hostname();
	const local = data.hosts.filter(h => h.status === "online" && h.name === name);
	if (local.length !== 1 || !local[0].host_id) {
		throw new Error(`Expected one online Omnigent host for ${name}, found ${local.length}. Check omni host status.`);
	}
	return local[0].host_id;
}

export interface Snapshot {
	id: string;
	host_id: string;
	harness: Harness;
	workspace: string;
	model_override: string;
	llm_model?: string;
	last_total_tokens?: number | null;
	context_window?: number | null;
	reasoning_effort?: string;
	status: string;
	active_response_id?: string | null;
	runner_online: boolean;
	terminal_pending: boolean;
	terminal_launch_args?: string[] | null;
	background_work_running?: boolean;
	background_task_count?: number;
	archived: boolean;
	external_session_id?: string;
	pending_inputs?: unknown[];
	pending_elicitations?: unknown[];
	blocked_on?: string;
}

export async function snapshot(id: string, signal: AbortSignal): Promise<Snapshot> {
	const response = await request(`/sessions/${encodeURIComponent(id)}?include_items=false&include_usage=false`, signal);
	const data = await response.json() as Snapshot;
	if (data.id !== id) throw new Error("Omnigent returned the wrong session");
	return data;
}

export function dashboard(id: string) {
	return new URL(`/c/${encodeURIComponent(id)}`, origin()).href;
}
