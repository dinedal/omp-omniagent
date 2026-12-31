import { setTimeout as delay } from "node:timers/promises";
import type { Usage } from "@oh-my-pi/pi-ai";
import { HttpError, request } from "./api";
import type { NativeItem } from "./transcript";

interface TurnArgs {
	id: string;
	prompt: string;
	signal: AbortSignal;
	submit?: (dispatch: () => void) => Promise<void>;
	cancel?: (signal: AbortSignal) => Promise<void>;
	onActivity?: (label: string) => void;
	onItem?: (item: NativeItem) => void;
	onApproval?: (waiting: boolean) => void;
	onCancelled?: () => void;
	yielded?: () => boolean;
	onSent?: (cursor: string | undefined, inputId: string | undefined) => void;
	resume?: { cursor?: string; inputId?: string };
}

interface State {
	status: string;
	runner_online: boolean;
	terminal_pending?: boolean;
	active_response_id?: string;
	pending_inputs?: unknown[];
	pending_elicitations?: unknown[];
	blocked_on?: string;
	sandbox_status?: { stage: string };
	inference_error?: string;
	llm_model?: string;
	external_session_id?: string;
	usage_by_model?: Record<string, Record<string, number | null>>;
	total_cost_usd?: number | null;
}

interface Page {
	data: (NativeItem & { response_id: string; content: { type: string; text?: string }[]; interrupted?: boolean })[];
	has_more: boolean;
}

interface NativeError { code?: string; message?: string }
interface StreamEvent {
	type: string;
	status?: string;
	error?: NativeError;
	response?: { error?: NativeError };
	blocked_on?: string;
	item?: NativeItem;
	data?: { cleared_pending_id?: string; item_id?: string };
}

function usageDelta(before: State | undefined, after: State): Usage | undefined {
	let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, total = 0, totalTokens = 0;
	for (const [model, counters] of Object.entries(after.usage_by_model ?? {})) {
		const previous = before?.usage_by_model?.[model];
		const delta = (key: string) => Math.max(0, (counters[key] ?? 0) - (previous?.[key] ?? 0));
		input += delta("input_tokens");
		output += delta("output_tokens");
		cacheRead += delta("cache_read_input_tokens");
		cacheWrite += delta("cache_creation_input_tokens");
		total += delta("total_cost_usd");
		// Native providers can include cache hits in input or hidden reasoning in total.
		totalTokens += counters.total_tokens == null
			? delta("input_tokens") + delta("output_tokens") + delta("cache_read_input_tokens") + delta("cache_creation_input_tokens")
			: delta("total_tokens");
	}
	if (after.total_cost_usd != null && (!before || before.total_cost_usd != null)) {
		total = Math.max(0, after.total_cost_usd - (before?.total_cost_usd ?? 0));
	}
	if (!totalTokens && !total) return;
	return { input, output, cacheRead, cacheWrite, totalTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } };
}

function post(body: object): RequestInit {
	return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

async function state(base: string, signal: AbortSignal): Promise<State> {
	return await (await request(`${base}?include_items=false`, signal)).json() as State;
}

function idle(s: State) {
	return s.status === "idle" && !s.active_response_id && !s.pending_inputs?.length && !s.pending_elicitations?.length && !s.blocked_on;
}

async function interrupt(id: string, cancel?: TurnArgs["cancel"]): Promise<void> {
	const base = `/sessions/${encodeURIComponent(id)}`;
	const signal = AbortSignal.timeout(8_000);
	try {
		if (cancel) await cancel(signal);
		else await (await request(`${base}/events`, signal, post({ type: "interrupt" }))).body?.cancel();
		while (!idle(await state(base, signal))) await delay(250, undefined, { signal });
	} catch (cause) {
		throw new Error("Could not confirm Omnigent interruption. Check the native terminal in the dashboard.", { cause });
	}
}

// Stream events are wake-ups, never authoritative output. Reconcile on EOF too.
async function* events(base: string, signal: AbortSignal): AsyncGenerator<StreamEvent> {
	const connection = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
	try {
		const { body } = await request(`${base}/stream`, connection);
		if (!body) throw new Error("Missing Omnigent stream");
		let buffer = "";
		for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
			buffer += chunk;
			let boundary: RegExpExecArray | null;
			while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
				const frame = buffer.slice(0, boundary.index);
				buffer = buffer.slice(boundary.index + boundary[0].length);
				const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
				if (data === "[DONE]") return;
				if (data) yield JSON.parse(data) as StreamEvent;
			}
		}
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof HttpError && error.status < 500) throw error;
		if (error instanceof SyntaxError) throw new Error("Malformed Omnigent event stream");
	}
}

export async function turn(args: TurnArgs): Promise<{ text: string; responseId?: string; model?: string; external?: string; usage?: Usage }> {
	const { id, prompt, resume, onActivity, onApproval, onSent } = args;
	const base = `/sessions/${encodeURIComponent(id)}`;
	const signal = AbortSignal.any([args.signal, AbortSignal.timeout(30 * 60_000)]);
	let sent = !!resume;
	let cursor = resume?.cursor;
	let inputId = resume?.inputId;
	let pendingId: string | undefined;
	let before: State | undefined;
	let started = false;
	let blocked = false;
	let blockedSince = 0;
	const deadline = Date.now() + 120_000;
	let replyDeadline: number | undefined;
	let answer: { text: string; responseId: string } | undefined;

	function checkAuth(error?: NativeError) {
		if (error?.code === "PROVIDER_AUTH_REQUIRED" || error?.message?.includes("PROVIDER_AUTH_REQUIRED")) {
			throw new Error("Mac Claude Code authentication is unavailable. Run /omni doctor to check or renew the host login. The assignment was not replayed.");
		}
	}

	function observe(item: NativeItem) {
		args.onItem?.(item);
		// Claude can persist its relay failure as assistant prose before the
		// failed event, or without that event on a reconnect. Never publish it.
		if (item.role !== "assistant" || item.is_meta || !item.content) return;
		for (const block of item.content) {
			if (block.type === "output_text" && block.text && /^(?:Please run \/login · )?API Error: 401\s*\{/.test(block.text)) {
				checkAuth({ message: block.text });
			}
		}
	}

	async function snapshot() {
		const s = await state(base, signal);
		if (s.status === "failed" || s.sandbox_status?.stage === "failed" || s.inference_error) {
			checkAuth({ message: s.inference_error });
			throw new Error("Omnigent native session failed. Check the runner and sign-in in the dashboard.");
		}
		const pending = s.pending_elicitations ?? [];
		if (pending.length || s.blocked_on) {
			blockedSince ||= Date.now();
			// Claude frequently opens and resolves a transient permission prompt by itself.
			if (!blocked && (pending.length || Date.now() - blockedSince >= 1_500)) {
				blocked = true;
				onApproval?.(true);
			}
		} else {
			if (blocked) onApproval?.(false);
			blocked = false;
			blockedSince = 0;
		}
		return s;
	}

	async function page(query: string): Promise<Page> {
		return await (await request(`${base}/items?${query}`, signal)).json() as Page;
	}

	async function reconcile() {
		const s = await snapshot();
		// Wait for two minutes of *continuous idle* without a reply. Work and
		// human review do not consume the final transcript's delivery window.
		if (!idle(s)) {
			replyDeadline = undefined;
			return;
		}
		replyDeadline ??= Date.now() + 120_000;
		for (;;) {
			// Claude's Stop hook can reach Omnigent before its last transcript
			// batch. An assistant preamble followed by a tool is not the answer.
			const history = await page(cursor ? `after=${encodeURIComponent(cursor)}` : "");
			for (const item of history.data) {
				if (item.status === "in_progress") {
					replyDeadline = undefined;
					return;
				}
				cursor = item.id;
				// Reconcile missing live events too. The transcript de-duplicates
				// by native item ID; it never drives dispatch or completion.
				observe(item);
				if (item.is_meta) continue;
				if (item.type === "function_call" || item.type === "function_call_output") {
					answer = undefined;
				} else if (item.role === "user") {
					const text = item.content.map(b => b.text).join("").trim();
					// Claude can persist the previous turn's interrupt marker after
					// the idle acknowledgement. Only skip it before our identified input.
					if (!started && inputId && item.id !== inputId && /^\[Request interrupted by user(?: for tool use)?\]$/.test(text)) continue;
					const matches = inputId ? item.id === inputId : text === prompt.trim();
					if (started || !matches) throw new Error("Another user message arrived in the Omnigent session. Check the dashboard.");
					started = true;
				} else if (started && item.role === "assistant") {
					if (item.interrupted || item.status === "cancelled") throw new Error("Omnigent turn interrupted");
					if (item.status === "failed") throw new Error("Omnigent response failed. Check the native terminal.");
					if (item.phase === "commentary") continue;
					const text = item.content.filter(b => b.type === "output_text").map(b => b.text).join("");
					if (text.trim()) answer = { text, responseId: item.response_id };
				}
			}
			if (!history.has_more) break;
			if (!history.data.length) throw new Error("Incomplete Omnigent message history");
		}
		if (answer || (started && args.yielded?.())) {
			// A terminal yield has already delivered the result through OMP; no native prose is required.
			const final = await snapshot();
			if (!idle(final)) {
				replyDeadline = undefined;
				return;
			}
			const usage = resume ? undefined : usageDelta(before, final);
			return { text: answer?.text ?? "", responseId: answer?.responseId, model: final.llm_model, external: final.external_session_id, usage };
		}
		if (Date.now() >= replyDeadline) throw new Error(started
			? "Omnigent recorded the prompt but no final reply. Check the native terminal for an approval."
			: "Omnigent did not mirror the prompt. The native worker may still be running or waiting for approval.");
	}

	try {
		signal.throwIfAborted();
		if (sent) {
			const result = await reconcile();
			if (result) return result;
		} else {
			for (;;) {
				before = await snapshot();
				if (idle(before) && before.runner_online && !before.terminal_pending) break;
				if (Date.now() >= deadline) throw new Error("Omnigent did not become ready. Check the runner and pending approvals.");
				await delay(1000, undefined, { signal });
			}
		}
		for (;;) {
			for await (const event of events(base, signal)) {
				if (!sent) {
					if (event.type !== "session.heartbeat") continue;
					cursor = (await page("order=desc&limit=1")).data[0]?.id;
					signal.throwIfAborted();
					// Journal the cursor before any write. If the connection dies between
					// dispatch and acknowledgement we reconcile, never re-submit.
					const dispatch = () => {
						onSent?.(cursor, undefined);
						sent = true;
					};
					if (args.submit) await args.submit(dispatch);
					else {
						dispatch();
						const body = post({ type: "message", data: { role: "user", content: [{ type: "input_text", text: prompt }] } });
						const receipt = await (await request(`${base}/events`, signal, body)).json() as { rejected?: boolean; item_id?: string; pending_id?: string };
						if (receipt.rejected) {
							sent = false;
							args.onCancelled?.();
							throw new Error("Omnigent rejected the prompt. Check the runner in the dashboard.");
						}
						inputId = receipt.item_id;
						pendingId = receipt.pending_id;
					}
					if (inputId) onSent?.(cursor, inputId);
					replyDeadline = Date.now() + 120_000;
					continue;
				}
				if (event.type === "session.input.consumed" && pendingId && event.data?.cleared_pending_id === pendingId) {
					inputId = event.data.item_id;
					onSent?.(cursor, inputId);
				}
				if (event.type === "response.output_item.done" && event.item) observe(event.item);
				if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
					onActivity?.(`Native tool: ${event.item.name?.replace(/[^\w.:-]/g, "").slice(0, 80) || "running"}`);
				}
				if (event.type === "session.interrupted" || event.type === "response.cancelled") throw new Error("Omnigent turn interrupted");
				if (event.type === "response.failed" || event.status === "failed") {
					checkAuth(event.error ?? event.response?.error);
					throw new Error("Omnigent turn failed. Check the native terminal.");
				}
				// A native Stop hook can precede the final transcript commit by
				// several seconds. Don't wait a further 15s for the next heartbeat.
				const messageSaved = event.type === "response.output_item.done" && event.item?.type === "message";
				if (messageSaved || event.type === "session.heartbeat" || event.type === "response.completed" ||
					event.type.startsWith("response.elicitation_") || event.blocked_on || event.type === "session.status") {
					if (event.status === "running") onActivity?.("Native agent working");
					const result = await reconcile();
					if (result) return result;
				}
			}
			if (sent) {
				const result = await reconcile();
				if (result) return result;
			} else if (Date.now() >= deadline) throw new Error("Could not subscribe to the Omnigent session stream");
			await delay(750, undefined, { signal });
		}
	} finally {
		if (sent && signal.aborted) {
			await interrupt(id, args.cancel);
			args.onCancelled?.();
		}
	}
}
