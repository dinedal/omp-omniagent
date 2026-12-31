import { setTimeout as delay } from "node:timers/promises";
import { api, request, snapshot } from "./api.ts";

const terminal = "terminal_antigravity_main";
const autoHint = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
const planHint = "Plan mode: research & plan only (shift+tab to cycle)";
const sending = new Set<string>();
const encoder = new TextEncoder();
class NotReady extends Error {}

interface Resource {
	id: string;
	type: string;
	session_id: string;
	name: string;
	metadata?: { terminal_name: string; session_key: string; running: boolean };
}

type Action =
	| { kind: "paste"; prompt: string; readOnly: boolean }
	| { kind: "submit"; prompt: string; dispatch?: () => void; readOnly: boolean }
	| { kind: "cancel"; prompt: string; external?: string };

async function terminalTarget(id: string, model: string, action: Action, signal: AbortSignal) {
	const state = await snapshot(id, signal);
	if (state.model_override !== model) throw new Error("The selected agy model changed; no terminal input sent");
	if (state.harness !== "antigravity-native" || state.archived || state.pending_inputs?.length ||
		state.pending_elicitations?.length) throw new Error("Unexpected agy session or pending interaction");
	if (!state.runner_online || state.terminal_pending || state.blocked_on) {
		throw new NotReady("Native agy is not ready; no input sent");
	}
	if (action.kind === "cancel") {
		// The last operator prompt must be our turn, even if a dashboard
		// operator has since sent another prompt in this same conversation.
		if (!state.external_session_id) throw new NotReady("Waiting for agy conversation identity");
		if (action.external && action.external !== state.external_session_id) throw new Error("Cannot confirm native agy conversation");
		const response = await request(`/sessions/${id}/items?type=message&order=desc&limit=32`, signal);
		const { data } = await response.json() as { data: { role: string; content: { text?: string }[]; status: string }[] };
		const input = data.find(row => row.role === "user");
		if (!input) throw new NotReady("Waiting for the first mirrored agy turn");
		if (input.content.map(b => b.text).join("").trim() !== action.prompt) throw new Error("The active agy turn changed");
		if (state.status === "idle" && data[0]?.role === "assistant" && data[0].status === "completed") return;
		if (state.status === "idle") throw new NotReady("Waiting for agy to acknowledge the mirrored turn");
		if (state.status !== "running") throw new Error("No running agy turn to cancel");
	} else if (state.status !== "idle") {
		throw new NotReady("Native agy is not idle; no input sent");
	}
	const path = `/sessions/${id}/resources/terminals`;
	const { data } = await (await request(path, signal)).json() as { data: Resource[] };
	const pane = data.find(item => item.id === terminal);
	if (!pane || pane.metadata?.running === false) throw new NotReady("Waiting for the native agy terminal");
	if (pane?.type !== "terminal" || pane.session_id !== id || pane.name !== "antigravity:main" ||
		pane.metadata?.terminal_name !== "antigravity" || pane.metadata.session_key !== "main" ||
		pane.metadata.running !== true) throw new Error("No running native agy terminal for this session");
	// Never use a resource's direct attach URL: it can contain a bearer capability.
	return `${api.replace(/^http:/, "ws:")}${path}/${terminal}/attach`;
}

// Omnigent 0.27 seeds a fresh attach with capture-pane, then restores the cursor and modes.
// Parse only this snapshot, never an incremental repaint or an earlier prompt in scrollback.
export function matchesComposer(seed: string, model: string, pasted?: string, cancelling = false, readOnly = false): boolean {
	const start = /^(?:\x1b\[\?1049h)?\x1b\[H\x1b\[2J/.exec(seed);
	const cursor = /\x1b\[\d+;(\d+)H\x1b\[\?25[hl](?:\x1b\[\?\d+h)*$/.exec(seed);
	if (!start || !cursor) return false;
	const rows = seed.slice(start[0].length, cursor.index).replace(/\x1b\[[\d;:]*m/g, "").trimEnd().split("\r\n");
	const footer = rows.pop()?.trim();
	const rule = rows.pop()?.trim();
	if (!footer || !rule || !/^─{8,}$/.test(rule)) return false;
	const status = /^(?:(\? for shortcuts|esc to cancel)\s+)?(auto|plan) · Gemini ([\w. -]+) · (low|medium|high|xhigh|max)$/.exec(footer);
	if (!status || (status[1] === "esc to cancel") !== cancelling) return false;
	const family = status[3].toLowerCase().replaceAll(" ", "-");
	if (!model?.startsWith("gemini-") || model.replace(/^gemini-(?:\d+-)?/, "") !== `${family}-${status[4]}`) return false;
	if (!cancelling && status[2] !== (readOnly ? "plan" : "auto")) return false;
	const top = rows.findLastIndex(row => row.trim() === rule);
	if (top < 0) return false;
	const prompt = rows[top + 1];
	if (!prompt?.startsWith("> ")) return false;
	if (pasted === undefined) {
		if (cursor[1] !== "3" || rows.length !== top + 2) return false;
		// agy shows its onboarding hint only before the first turn. Later the
		// empty composer is a full-width padded row, still in shortcuts mode.
		const blank = prompt.length === rule.length && /^> +$/.test(prompt);
		if (cancelling) return blank;
		return prompt.trimEnd() === `> ${readOnly ? planHint : autoHint}` || status[1] === "? for shortcuts" && blank;
	}
	const draft = rows.slice(top + 1).join("\n").slice(2).trimEnd();
	// A folded paste cannot prove its contents. Never press Enter on one.
	return draft === pasted.trimEnd();
}

async function sendOnce(id: string, model: string, signal: AbortSignal, action: Action) {
	const url = await terminalTarget(id, model, action, signal);
	if (!url) return;
	signal.throwIfAborted();
	const socket = new WebSocket(url);
	socket.binaryType = "arraybuffer";
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const abort = () => reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	let sent = false;
	socket.onclose = socket.onerror = () => reject(new Error("Omnigent terminal disconnected; inspect the AGY terminal"));
	socket.onmessage = event => {
		if (typeof event.data === "string" || signal.aborted) return;
		if (sent) {
			resolve();
			return;
		}
		const seed = new TextDecoder().decode(event.data);
		const draft = action.kind === "submit" ? action.prompt : undefined;
		if (!matchesComposer(seed, model, draft, action.kind === "cancel", action.kind !== "cancel" && action.readOnly)) {
			reject(action.kind !== "submit" ? new NotReady("agy composer is not empty or ready; no input sent") :
				new Error(`Could not verify agy ${action.kind}; inspect the terminal`));
			return;
		}
		sent = true;
		try {
			if (action.kind === "submit") action.dispatch?.();
			const payload = action.kind === "paste" ? `\x1b[200~${action.prompt}\x1b[201~` : action.kind === "submit" ? "\r" : "\x1b";
			socket.send(encoder.encode(payload));
		} catch {
			reject(new Error("AGY terminal write failed; inspect the terminal"));
		}
	};
	try {
		await promise;
	} finally {
		signal.removeEventListener("abort", abort);
		socket.onmessage = null;
		socket.close();
	}
}

// Native tools can reach the MCP bridge before Omnigent mirrors the first
// input. Retry only a read-only preflight that sent zero terminal bytes.
async function whenReady(id: string, model: string, signal: AbortSignal, action: Exclude<Action, { kind: "submit" }>) {
	for (;;) {
		try { return await sendOnce(id, model, signal, action); }
		catch (error) {
			if (!(error instanceof NotReady)) throw error;
			await delay(action.kind === "cancel" ? 250 : 750, undefined, { signal });
		}
	}
}

// Omnigent 0.27 has no native interrupt handler for terminal-driven agy.
// Escape is valid only on the running composer, never a permission dialog.
export async function cancelAgy(id: string, model: string, prompt: string, signal: AbortSignal, external?: string) {
	if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid agy session ID");
	await whenReady(id, model, signal, { kind: "cancel", prompt, external });
}

export async function sendAgy(id: string, model: string, prompt: string, signal: AbortSignal, dispatch?: () => void, readOnly = false): Promise<void> {
	if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid agy session ID");
	if (!/^OMP coding task [a-f0-9]{10}: call omp__brief for instructions\.$/.test(prompt)) {
		throw new Error("Expected agy message text, not terminal commands or control characters");
	}
	if (sending.has(id)) throw new Error("Already submitting to this agy session");
	sending.add(id);
	try {
		// Omnigent can briefly report idle before terminal_pending becomes true.
		// Cold CLI startup also competes with parallel workers. Wait for the actual
		// composer, retrying only read-only probes that sent zero bytes.
		const startup = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
		await whenReady(id, model, startup, { kind: "paste", prompt, readOnly });
		// A successful paste is never repeated, even if the verification times out.
		const verify = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
		await delay(200, undefined, { signal: verify });
		await sendOnce(id, model, verify, { kind: "submit", prompt, dispatch, readOnly });
	} finally {
		sending.delete(id);
	}
}
