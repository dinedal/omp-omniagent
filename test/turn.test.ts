import { expect, spyOn, test } from "bun:test";
import { approvalSummary } from "../src/approvals";
import { turn } from "../src/turn";

const args = { id: "test", prompt: "hello", signal: new AbortController().signal };
const user = { id: "u", role: "user", content: [{ type: "input_text", text: "hello" }] };
const assistant = { id: "a", role: "assistant", response_id: "resp", content: [{ type: "output_text", text: "answer" }] };
const idle = { runner_online: true, status: "idle", llm_model: "native" };
const heartbeat = "data: {\"type\":\"session.heartbeat\"}\r\n\r\n";
const statusPath = "?include_items=false&include_usage=false";

function transport(handler: (path: string, body?: string) => Response | Promise<Response>) {
	const implementation = async (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
		handler(String(url).split("/sessions/test")[1]!, init?.body?.toString());
	return spyOn(globalThis, "fetch").mockImplementation(Object.assign(implementation, { preconnect: fetch.preconnect }));
}

// Expire just the operation reading the stalled response, without sleeping.
function deadlines() {
	let latest: AbortController;
	const timer = spyOn(AbortSignal, "timeout").mockImplementation(() => (latest = new AbortController()).signal);
	const reason = new DOMException("Transport timed out", "TimeoutError");
	return {
		restore: () => timer.mockRestore(),
		stallHeaders() {
			latest.abort(reason);
			return new Promise<Response>(() => {});
		},
		stallBody() {
			const read = latest;
			return new Response(new ReadableStream({ pull() { read.abort(reason); } }, { highWaterMark: 0 }));
		},
	};
}

test("stream loss reconciles paginated history without resubmission or double billing", async () => {
	let posts = 0;
	let streams = 0;
	let usageReads = 0;
	const sent: unknown[] = [];
	const mock = transport((path, body) => {
		if (path === "/stream") return new Response(++streams === 1 ? heartbeat : heartbeat + "data: [DONE]\n\n");
		if (path === "/events") {
			expect(JSON.parse(body!).type).toBe("message");
			posts++;
			return Response.json({ item_id: "u" });
		}
		if (path.includes("order=desc")) return Response.json({ data: [{ id: "old" }] });
		if (path.endsWith("after=old")) return Response.json({ data: [user], has_more: true });
		if (path.endsWith("after=u")) return Response.json({ data: [{ ...assistant, phase: "commentary" }, assistant] });
		if (path === statusPath) return Response.json(streams === 1 ? { status: "running" } : idle);
		usageReads++;
		return Response.json({ ...idle, usage_by_model: { native: { input_tokens: posts ? 20 : 10, output_tokens: 5, cache_read_input_tokens: posts ? 6 : 2 } }, total_cost_usd: posts ? 0.75 : 0.25 });
	});
	try {
		const result = await turn({ ...args, onSent: (...ids) => sent.push(ids) });
		expect(result).toMatchObject({ text: "answer", responseId: "resp", usage: { input: 10, output: 0, cacheRead: 4, totalTokens: 14, cost: { total: 0.5 } } });
		expect(sent).toEqual([["old", undefined], ["old", "u"]]);
		expect(posts).toBe(1);
		expect(usageReads).toBe(2);
	} finally {
		mock.mockRestore();
	}
});

test("a local Claude relay 401 cannot become a successful final answer or be replayed", async () => {
	const message = 'Please run /login · API Error: 401 {"error":{"code":"PROVIDER_AUTH_REQUIRED"}}';
	for (const failure of [
		{ type: "session.status", status: "failed", error: { message } },
		{ type: "response.failed", response: { error: { code: "PROVIDER_AUTH_REQUIRED" } } },
		{ type: "response.output_item.done", item: { ...assistant, type: "message", content: [{ type: "output_text", text: message }] } },
	]) {
		let posts = 0;
		const mock = transport(path => {
			if (path === "/stream") return new Response(heartbeat + `data: ${JSON.stringify(failure)}\n\n`);
			if (path === "/events") { posts++; return Response.json({ item_id: "u" }); }
			if (path.startsWith("/items")) return Response.json({ data: posts ? [user, { ...assistant, content: [{ type: "output_text", text: message }] }] : [] });
			return Response.json(idle);
		});
		try {
			await expect(turn(args)).rejects.toThrow(/Mac Claude Code.*\/omni doctor/);
			expect(posts).toBe(1);
		} finally { mock.mockRestore(); }
	}
});

test("REST reconciliation surfaces the actual relay error but allows a discussion of the error code", async () => {
	const message = 'Please run /login · API Error: 401 {"error":{"code":"PROVIDER_AUTH_REQUIRED"}}';
	let text = message;
	const mock = transport(path => Response.json(path.startsWith("/items") ?
		{ data: [user, { ...assistant, content: [{ type: "output_text", text }] }] } : idle));
	try {
		await expect(turn({ ...args, resume: { inputId: "u" } })).rejects.toThrow(/Mac Claude Code.*\/omni doctor/);
		text = `The log showed ${message}`;
		expect((await turn({ ...args, resume: { inputId: "u" } })).text).toBe(text);
	} finally { mock.mockRestore(); }
});

test("resuming rejects a second user message rather than attributing its reply to the original prompt", async () => {
	const mock = transport(path => Response.json(path.startsWith("/items") ? { data: [user, assistant, { ...user, id: "other" }, assistant] } : idle));
	try {
		await expect(turn({ ...args, resume: { inputId: "u" } })).rejects.toThrow("Another user");
		expect(mock).toHaveBeenCalledTimes(2);
	} finally {
		mock.mockRestore();
	}
});

test("a late Claude cancellation marker cannot hide the acknowledged replacement's answer", async () => {
	const marker = { ...user, id: "previous", content: [{ type: "input_text", text: "[Request interrupted by user for tool use]" }] };
	const mock = transport(path => Response.json(path.startsWith("/items") ? { data: [marker, user, assistant] } : idle));
	try {
		expect((await turn({ ...args, resume: { inputId: "u" } })).text).toBe("answer");
		await expect(turn({ ...args, resume: { inputId: "other" } })).rejects.toThrow("Another user");
	} finally { mock.mockRestore(); }
});

test("a Stop hook before the final transcript batch cannot publish pre-tool narration", async () => {
	const mock = transport(path => {
		if (path === "/stream") return new Response(heartbeat);
		if (path.endsWith("after=result")) return Response.json({ data: [assistant] });
		if (path.startsWith("/items")) return Response.json({ data: [
			user, { ...assistant, id: "intro", content: [{ type: "output_text", text: "I'll check" }] },
			{ id: "call", type: "function_call" }, { id: "result", type: "function_call_output" },
		] });
		return Response.json(idle);
	});
	try {
		expect((await turn({ ...args, resume: { inputId: "u" } })).text).toBe("answer");
	} finally { mock.mockRestore(); }
});

test("a late message commit wakes an idle turn even when the SSE connection remains open", async () => {
	let saved = false;
	const mock = transport(path => {
		if (path === "/stream") {
			saved = true;
			const event = { type: "response.output_item.done", item: { type: "message" } };
			return new Response(new ReadableStream({ start(controller) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
			} }));
		}
		if (path.startsWith("/items")) return Response.json({ data: saved ? [assistant] : [user] });
		return Response.json(idle);
	});
	try {
		const answer = await turn({ ...args, resume: { inputId: "u" }, signal: AbortSignal.timeout(1000) });
		expect(answer.text).toBe("answer");
	} finally { mock.mockRestore(); }
});

test("terminal structured replies do not require duplicate native prose", async () => {
	const mock = transport(path => Response.json(path.startsWith("/items") ? { data: [user] } : idle));
	try {
		const result = await turn({ ...args, resume: { inputId: "u" }, yielded: () => true });
		expect(result.text).toBe("");
		expect(result.responseId).toBeUndefined();
	} finally { mock.mockRestore(); }
});

test("terminal submit replaces POST and recovers from a missed completion", async () => {
	let submits = 0;
	const mock = transport((path, body) => {
		expect(body).toBeUndefined();
		if (path === "/stream") return new Response(heartbeat);
		if (path.startsWith("/items")) return Response.json({ data: submits ? [user, assistant] : [] });
		return Response.json(idle);
	});
	try {
		const result = await turn({ ...args, submit: async dispatch => { dispatch(); submits++; } });
		expect(result.text).toBe("answer");
		expect(submits).toBe(1);
	} finally {
		mock.mockRestore();
	}
});

test("a terminal approval beyond 30 minutes and a late answer never interrupt or repeat the submission", async () => {
	let now = 10_000;
	let snapshots = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	// Accelerate the former turn-wide timer as well as the wall clock. Each individual read is fast.
	const lifetime = new AbortController();
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	const timers = spyOn(AbortSignal, "timeout").mockImplementation(ms => ms >= 30 * 60_000 ? lifetime.signal : timeout(ms));
	const approvals: boolean[] = [];
	const actions: string[] = [];
	const mock = transport((path, body) => {
		expect(body).toBeUndefined();
		if (path === "/stream") return new Response(heartbeat.repeat(6));
		if (path.includes("order=desc")) return Response.json({ data: [] });
		if (path.startsWith("/items")) return Response.json({ data: path.endsWith("after=u") ? [assistant] : [user] });
		if (path !== statusPath || !actions.length) return Response.json(idle);
		if (++snapshots === 2) {
			now += 31 * 60_000;
			lifetime.abort();
		}
		if (snapshots < 3) return Response.json({ ...idle, pending_elicitations: [{ elicitation_id: "review" }] });
		if (snapshots === 3) return Response.json({ status: "running" });
		return Response.json(idle);
	});
	try {
		const result = await turn({ ...args, submit: async dispatch => { dispatch(); actions.push("submit"); },
			cancel: async () => { actions.push("interrupt"); }, onCancelled: () => actions.push("clear"),
			onApproval: waiting => approvals.push(waiting) });
		expect(result.text).toBe("answer");
		expect(actions).toEqual(["submit"]);
		expect(approvals).toEqual([true, false]);
	} finally { mock.mockRestore(); timers.mockRestore(); clock.mockRestore(); }
});

test("elicitation events promptly reconcile the pending set, not the event payload", async () => {
	const a = { elicitation_id: "a", params: { message: "private" } };
	const b = { elicitation_id: "b" };
	const changed = { ...b, params: { message: "different private context" } };
	const pending = [[], [], [a], [a], [b], [a, b], [b, a], [b], [changed], []];
	let index = 0;
	const approvals: unknown[] = [];
	const mock = transport(path => {
		if (path === "/stream") {
			const request = 'data: {"type":"response.elicitation_request","params":{"message":"untrusted"}}\n\n';
			const resolved = 'data: {"type":"response.elicitation_resolved"}\n\n';
			return new Response(new ReadableStream({ start(controller) {
				controller.enqueue(new TextEncoder().encode(request.repeat(6) + resolved + request + resolved));
			} }));
		}
		if (path.startsWith("/items")) return Response.json({ data: [user, assistant] });
		expect(path).toBe(statusPath);
		const current = pending[index++];
		return Response.json(index < pending.length ? { status: "running", pending_elicitations: current } : idle);
	});
	try {
		const result = await turn({ ...args, signal: AbortSignal.timeout(1000), resume: { inputId: "u" },
			onApproval: (waiting, summary) => approvals.push([index, waiting, summary]) });
		expect(result.text).toBe("answer");
		expect(approvals).toEqual([
			[3, true, approvalSummary([a])], [5, true, approvalSummary([b])], [6, true, approvalSummary([a, b])],
			[8, true, approvalSummary([b])], [9, true, approvalSummary([changed])], [10, false, undefined],
		]);
	} finally { mock.mockRestore(); }
});

test("a blocked hint alone is debounced, then reports generic human input until it clears", async () => {
	let now = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const approvals: unknown[] = [];
	const mock = transport(path => {
		if (path === "/stream") return new Response(heartbeat.repeat(4));
		if (path.startsWith("/items")) return Response.json({ data: [user, assistant] });
		now += 1000;
		return Response.json(now < 5000 ? { ...idle, blocked_on: "untrusted" } : idle);
	});
	try {
		const result = await turn({ ...args, resume: { inputId: "u" },
			onApproval: (waiting, summary) => approvals.push([now, waiting, summary]) });
		expect(result.text).toBe("answer");
		expect(approvals).toEqual([[3000, true, approvalSummary([])], [5000, false, undefined]]);
	} finally { mock.mockRestore(); clock.mockRestore(); }
});

test("a stalled receipt, status or history read leaves the sent journal intact without an interrupt or replay", async () => {
	for (const stalled of ["receipt", "headers", "status", "history"]) {
		const timers = deadlines();
		const writes: string[] = [];
		const journal: string[] = [];
		const mock = transport((path, body) => {
			if (path === "/stream") return new Response(heartbeat.repeat(2));
			if (path === "/events") {
				writes.push(JSON.parse(body!).type);
				return stalled === "receipt" ? timers.stallBody() : Response.json({ item_id: "u" });
			}
			if (path.includes("order=desc")) return Response.json({ data: [] });
			if (path.startsWith("/items")) return timers.stallBody();
			if (writes.length && stalled === "headers") return timers.stallHeaders();
			if (writes.length && stalled === "status") return timers.stallBody();
			return Response.json(idle);
		});
		try {
			await expect(turn({ ...args, onSent: (_, id) => journal.push(id ?? "sent"),
				onCancelled: () => journal.push("clear") })).rejects.toThrow("Transport timed out");
			expect(writes).toEqual(["message"]);
			expect(journal).toEqual(stalled === "receipt" ? ["sent"] : ["sent", "u"]);
		} finally { mock.mockRestore(); timers.restore(); }
	}
});

test("an unresponsive stream expires and reconciles without writing to the native session", async () => {
	const timers = deadlines();
	let connected = false;
	const mock = transport((path, body) => {
		expect(body).toBeUndefined();
		if (path === "/stream") { connected = true; return timers.stallBody(); }
		if (path.startsWith("/items")) return Response.json({ data: [user, assistant] });
		return Response.json(connected ? idle : { status: "running" });
	});
	try {
		expect((await turn({ ...args, resume: { inputId: "u" } })).text).toBe("answer");
	} finally { mock.mockRestore(); timers.restore(); }
});

test("a stalled usage baseline or final accounting read cannot lose a verified answer or bill historical usage", async () => {
	for (const baseline of [false, true]) {
		const timers = deadlines();
		let posts = 0;
		const mock = transport(path => {
			if (path === "/stream") return new Response(heartbeat);
			if (path === "/events") { posts++; return Response.json({ item_id: "u" }); }
			if (path.startsWith("/items")) return Response.json({ data: posts ? [user, assistant] : [] });
			if (path === statusPath) return Response.json(idle);
			return baseline === !posts ? timers.stallBody() : Response.json({ ...idle, total_cost_usd: posts ? 8 : 5 });
		});
		try {
			const result = await turn(args);
			expect(result.text).toBe("answer");
			expect(result.usage).toBeUndefined();
			expect(posts).toBe(1);
		} finally { mock.mockRestore(); timers.restore(); }
	}
});

test("an idle mirror timeout distinguishes missing prompts from missing answers without replay", async () => {
	for (const seen of [false, true]) {
		let now = 1;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const mock = transport((path, body) => {
			expect(body).toBeUndefined();
			if (path === "/stream") { now += 121_000; return new Response(heartbeat); }
			if (path.startsWith("/items")) return Response.json({ data: seen && path === "/items?" ? [user] : [] });
			return Response.json(idle);
		});
		try {
			await expect(turn({ ...args, resume: {} })).rejects.toThrow(seen ? "recorded the prompt" : "did not mirror the prompt");
		} finally { mock.mockRestore(); clock.mockRestore(); }
	}
});

test("a stream that subscribes too late cannot dispatch the prompt", async () => {
	let now = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const writes: string[] = [];
	const mock = transport((path, body) => {
		if (path === "/stream") { now += 121_000; return new Response(heartbeat); }
		if (path.startsWith("/items")) return Response.json({ data: [] });
		if (body) writes.push(body);
		return Response.json(idle);
	});
	try {
		await expect(turn(args)).rejects.toThrow("Could not subscribe");
		expect(writes).toEqual([]);
	} finally { mock.mockRestore(); clock.mockRestore(); }
});

test("caller abort while awaiting a receipt interrupts once but cannot clear an unconfirmed journal", async () => {
	const timers = deadlines();
	const caller = new AbortController();
	const actions: string[] = [];
	const mock = transport((path, body) => {
		if (path === "/stream") return new Response(heartbeat);
		if (path.startsWith("/items")) return Response.json({ data: [] });
		if (body) {
			const action = JSON.parse(body).type;
			actions.push(action);
			if (action === "message") {
				caller.abort();
				return new Promise<Response>(() => {});
			}
		}
		if (path === statusPath && caller.signal.aborted) return timers.stallBody();
		return Response.json(idle);
	});
	try {
		await expect(turn({ ...args, signal: caller.signal, onSent: () => actions.push("journal"),
			onCancelled: () => actions.push("clear") })).rejects.toThrow("Could not confirm Omnigent interruption");
		expect(actions).toEqual(["journal", "message", "interrupt"]);
	} finally { mock.mockRestore(); timers.restore(); }
});

test("abort after launch uses an independent interrupt and pins the confirmed idle conversation", async () => {
	const calls: string[] = [];
	const mock = transport((path, body) => {
		calls.push(body ? JSON.parse(body).type : path);
		return Response.json({ ...idle, external_session_id: body ? "unconfirmed" : "confirmed" });
	});
	try {
		await expect(turn({ ...args, resume: { inputId: "u" }, signal: AbortSignal.abort(),
			onCancelled: external => calls.push(`cancelled:${external}`) })).rejects.toThrow();
		expect(calls).toEqual(["interrupt", statusPath, "cancelled:confirmed"]);
	} finally {
		mock.mockRestore();
	}
});
