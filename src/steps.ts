import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Model, type ToolCall,
	type ToolResultMessage, type Usage } from "@oh-my-pi/pi-ai";
import type { Result } from "./bridge";

export interface Answer {
	text: string;
	responseId?: string;
	model?: string;
	usage?: Usage;
}
export type Step = ToolCall | Answer;
interface Pending {
	tool: ToolCall;
	completed?: ToolResultMessage;
	finish(result: Result): void;
	signal: AbortSignal;
}

export function failure(text: string): Result {
	return { content: [{ type: "text", text }], isError: true };
}

// One native turn may span many OMP streams. A completed CLI tool is never replayed;
// only a pending MCP call crosses this queue, and only once, even for parallel requests.
export class Steps {
	#queue: Pending[] = [];
	#parked?: Pending;
	#reader?: PromiseWithResolvers<Step>;
	#end?: Answer | Error;
	#mail: Result["content"] = [];

	get parked() { return this.#parked?.tool; }

	inbox(): Result {
		if (!this.#mail.length) return { isError: false, content: [{ type: "text", text: "No new OMP mail" }] };
		const content = this.#mail;
		this.#mail = [];
		return { content, isError: false };
	}

	request(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Result> {
		if (this.#end || signal.aborted) return Promise.resolve(failure("Native turn ended"));
		if (this.#queue.length >= 32) return Promise.resolve(failure("Too many concurrent tool calls"));
		const tool: ToolCall = { type: "toolCall", id: randomUUID(), name, arguments: args };
		const result = Promise.withResolvers<Result>();
		this.#queue.push({ tool, finish: result.resolve, signal });
		this.#flush();
		return result.promise;
	}

	respond(result: Pick<ToolResultMessage, "toolCallId" | "content" | "isError">) {
		const entry = this.#parked;
		if (!entry || result.toolCallId !== entry.tool.id) throw new Error("Mismatched OMP tool result");
		this.#parked = undefined;
		entry.finish({ content: result.content, isError: result.isError });
	}

	// Rewind and context rollover can remove the just-completed tool from
	// the next model input. Keep only its finalized OMP message, never replay it.
	remember(message: ToolResultMessage) {
		const entry = this.#parked;
		if (entry && entry.tool.id === message.toolCallId && entry.tool.name === message.toolName) entry.completed = message;
	}

	continue(context: Context) {
		const id = this.#parked?.tool.id;
		if (!id) throw new Error("Overlapping OMP turns in one native session");
		const index = context.messages.findLastIndex(m => m.role === "toolResult" && m.toolCallId === id);
		const result = context.messages[index];
		if (result?.role !== "toolResult") {
			if (this.#parked?.completed) return this.respond(this.#parked.completed);
			throw new Error(`Missing OMP result for ${this.#parked?.tool.name} (${id}); refusing to repeat a tool`);
		}
		// Keep authentic user/peer mail separate from untrusted file and command output.
		for (const m of context.messages.slice(index + 1)) {
			if (m.role !== "user" && m.role !== "developer") continue;
			const origin = m.attribution === "agent" || (m.role === "user" && m.parentIrc) ? "peer" :
				m.role === "user" && !m.synthetic ? "user" : "host";
			this.#mail.push({ type: "text", text: `[OMP ${origin}]\n` });
			if (typeof m.content === "string") this.#mail.push({ type: "text", text: m.content });
			else this.#mail.push(...m.content);
		}
		this.respond(this.#mail.length ? { ...result, content: [...result.content,
			{ type: "text", text: "New OMP mail. Call omp__inbox now for the message." }] } : result);
	}

	next() {
		if (this.#reader || this.#parked) throw new Error("Only one OMP step can own a worker");
		const reader = this.#reader = Promise.withResolvers<Step>();
		this.#flush();
		return reader.promise;
	}

	end(result: Answer | Error) {
		if (this.#end) return;
		this.#end = result;
		const closed = failure("The native session ended before execution");
		for (const entry of this.#queue) entry.finish(closed);
		this.#queue.length = 0;
		this.#parked?.finish(failure("Turn ended; inspect OMP before retrying this operation"));
		this.#parked = undefined;
		this.#flush();
	}

	#flush() {
		const reader = this.#reader;
		if (!reader) return;
		if (this.#end instanceof Error) reader.reject(this.#end);
		else if (this.#end) reader.resolve(this.#end);
		else {
			while (this.#queue[0]?.signal.aborted) this.#queue.shift()!.finish(failure("Tool request cancelled"));
			if (!this.#queue.length) return;
			this.#parked = this.#queue.shift()!;
			reader.resolve(this.#parked.tool);
		}
		this.#reader = undefined;
	}
}

export function streamStep(model: Model, signal: AbortSignal | undefined, execute: () => Promise<Step>) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
		content: [], stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	stream.push({ type: "start", partial: message });
	const part = { contentIndex: 0, partial: message };
	void stream.trackLocalWork(execute()).then(step => {
		if ("type" in step) {
			message.stopReason = "toolUse";
			message.content.push(step);
			stream.push({ type: "toolcall_start", ...part });
			stream.push({ type: "toolcall_delta", ...part, delta: JSON.stringify(step.arguments) });
			stream.push({ type: "toolcall_end", ...part, toolCall: step });
		} else {
			if (step.usage) message.usage = step.usage;
			message.responseId = step.responseId;
			message.content.push({ type: "text", text: step.text });
			stream.push({ type: "text_start", ...part });
			stream.push({ type: "text_delta", ...part, delta: step.text });
			stream.push({ type: "text_end", ...part, content: step.text });
		}
		stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
	}).catch(error => {
		message.stopReason = signal?.aborted ? "aborted" : "error";
		message.errorMessage = error instanceof Error ? error.message : String(error);
		stream.push({ type: "error", reason: message.stopReason, error: message });
	});
	return stream;
}
