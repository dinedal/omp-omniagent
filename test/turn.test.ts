import { expect, spyOn, test } from "bun:test";
import { turn } from "../src/turn";

const args = { id: "test", prompt: "hello", signal: new AbortController().signal };
const user = { id: "u", role: "user", content: [{ type: "input_text", text: "hello" }] };
const assistant = { id: "a", role: "assistant", response_id: "resp", content: [{ type: "output_text", text: "answer" }] };
const idle = { runner_online: true, status: "idle", llm_model: "native" };
const heartbeat = "data: {\"type\":\"session.heartbeat\"}\r\n\r\n";

function transport(handler: (path: string, body?: string) => Response) {
	const implementation = async (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
		handler(String(url).split("/sessions/test")[1]!, init?.body?.toString());
	return spyOn(globalThis, "fetch").mockImplementation(Object.assign(implementation, { preconnect: fetch.preconnect }));
}

test("stream loss reconciles paginated history without resubmission or double billing", async () => {
	let posts = 0;
	let streams = 0;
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
		if (streams === 1) return Response.json({ status: "running" });
		return Response.json({ ...idle, usage_by_model: { native: { input_tokens: posts ? 20 : 10, output_tokens: 5, cache_read_input_tokens: posts ? 6 : 2 } }, total_cost_usd: posts ? 0.75 : 0.25 });
	});
	try {
		const result = await turn({ ...args, onSent: (...ids) => sent.push(ids) });
		expect(result).toMatchObject({ text: "answer", responseId: "resp", usage: { input: 10, output: 0, cacheRead: 4, totalTokens: 14, cost: { total: 0.5 } } });
		expect(sent).toEqual([["old", undefined], ["old", "u"]]);
		expect(posts).toBe(1);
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

test("a long native approval followed by a late answer neither times out nor resubmits the task", async () => {
	let now = 10_000;
	let snapshots = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const approvals: boolean[] = [];
	const mock = transport((path, body) => {
		expect(body).toBeUndefined();
		if (path === "/stream") return new Response(heartbeat.repeat(3));
		if (path.startsWith("/items")) return Response.json({ data: path.endsWith("after=u") ? [assistant] : [user] });
		now += 130_000;
		if (++snapshots < 3) return Response.json({ ...idle, pending_elicitations: [{ id: "review" }] });
		return Response.json(idle);
	});
	try {
		const result = await turn({ ...args, resume: {}, onApproval: waiting => approvals.push(waiting) });
		expect(result.text).toBe("answer");
		expect(approvals).toEqual([true, false]);
	} finally { mock.mockRestore(); clock.mockRestore(); }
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

test("abort after launch uses an independent interrupt and verifies idle", async () => {
	const calls: string[] = [];
	const mock = transport((path, body) => {
		calls.push(body ? JSON.parse(body).type : path);
		return Response.json(idle);
	});
	try {
		await expect(turn({ ...args, resume: { inputId: "u" }, signal: AbortSignal.abort(),
			onCancelled: () => calls.push("confirmed") })).rejects.toThrow();
		expect(calls).toEqual(["interrupt", "?include_items=false", "confirmed"]);
	} finally {
		mock.mockRestore();
	}
});
