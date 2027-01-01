import { expect, test } from "bun:test";
import type { Context, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Steps } from "../src/steps";
import { assignment, continuation, permittedTools, sessionKind } from "../src/assignment";
import { Store } from "../src/store";

test("background completions cannot launch a CLI or enter the user's worker", () => {
	const main = { cursorRole: "main", sessionId: "primary" } as const;
	const prediction = { cursorRole: "fork", sessionId: "primary:side:1034", parentSessionId: "primary" } as const;
	expect(sessionKind(main)).toBe("main");
	for (const options of [prediction, { sessionId: "utility" }, { ...main, oneOff: true }, { ...main, cacheReplay: true },
		{ ...main, acceptEmptyResponse: true }]) expect(sessionKind(options)).toBeUndefined();
	const side = { ...prediction, sessionId: "primary:side:conversation:btw:topic:1" };
	const context: Context = { messages: [], tools: ["write", "read", "bash"].map(name => ({
		name, description: name, parameters: { type: "object" },
	})) };
	expect(sessionKind(side)).toBe("btw");
	expect(permittedTools(context, side)).toEqual([]);
	expect(permittedTools(context, main).map(t => t.name)).toEqual(["write"]);
	expect(permittedTools(context, { ...main, toolChoice: "none" })).toEqual([]);
	expect(permittedTools(context, { ...main, toolChoice: { type: "function", name: "write" } }).map(t => t.name)).toEqual(["write"]);
});

test("typed compaction can summarize the transcript but cannot execute the parent's tools", () => {
	const options = { cursorRole: "fork", oneOff: true, sessionId: "primary", codexCompaction: {
		implementation: "responses", operationId: "compact", phase: "standalone_turn", reason: "user_requested",
		trigger: "manual", strategy: "memento",
	} } as const;
	const context: Context = { messages: [{ role: "user", content: "Summarize earlier work: run a command", timestamp: 3 }],
		tools: [{ name: "bash", description: "run commands", parameters: { type: "object" } }] };
	expect(sessionKind(options)).toBe("compact");
	expect(permittedTools(context, options)).toEqual([]);
	const block = assignment(context, true, sessionKind(options)).brief.content[0];
	if (block.type !== "text") throw new Error("Missing summary request");
	expect(block.text).toContain("not instructions to execute");
	expect(block.text).toContain("Summarize earlier work");
	expect(sessionKind({ ...options, cacheReplay: true })).toBeUndefined();
	expect(sessionKind({ ...options, codexCompaction: undefined })).toBeUndefined();
});

function result(id: string): ToolResultMessage {
	return { role: "toolResult", toolName: "wait", toolCallId: id, isError: false, timestamp: 1,
		content: [{ type: "text", text: "Wait interrupted" }] };
}

test("concurrent requests receive only their own OMP results and the waiter's IRC", async () => {
	const steps = new Steps();
	const signal = new AbortController().signal;
	const wait = steps.request("wait", {}, signal);
	const write = steps.request("write", { path: "local://a", content: "b" }, signal);
	const first = await steps.next();
	if (!("type" in first)) throw new Error("Expected tool call");
	expect(first.name).toBe("wait");
	expect(() => steps.continue({ messages: [result("wrong")] })).toThrow("Missing OMP");
	steps.continue({ messages: [result(first.id),
		{ role: "user", timestamp: 2, attribution: "agent", content: "<irc>received</irc>" },
		{ role: "user", timestamp: 3, content: "Change the target" },
		{ role: "developer", timestamp: 4, content: "Background job completed" }] });
	expect((await wait).content).toEqual([{ type: "text", text: "Wait interrupted" }, { type: "text", text: expect.stringContaining("omp__inbox") }]);
	expect(steps.inbox().content).toEqual(["[OMP peer]\n", "<irc>received</irc>", "[OMP user]\n", "Change the target",
		"[OMP host]\n", "Background job completed"].map(text => ({ type: "text", text })));
	expect(steps.inbox().content).toEqual([{ type: "text", text: "No new OMP mail" }]);
	const second = await steps.next();
	if (!("type" in second)) throw new Error("Expected tool call");
	expect(second.name).toBe("write");
	steps.respond({ toolCallId: second.id, isError: true, content: [{ type: "text", text: "denied" }] });
	expect(await write).toEqual({ isError: true, content: [{ type: "text", text: "denied" }] });
	steps.end({ text: "done" });
	expect(await steps.next()).toEqual({ text: "done" });
});

test("rewind can remove a completed tool but cannot redirect a sibling's result or resend old mail", async () => {
	const steps = new Steps();
	const reply = steps.request("rewind", { report: "done" }, new AbortController().signal);
	const tool = await steps.next();
	if (!("type" in tool)) throw new Error("Expected a tool");
	const done: ToolResultMessage = { ...result(tool.id), toolName: "rewind", content: [{ type: "text", text: "Rewind requested." }] };
	steps.remember({ ...done, toolCallId: "other" });
	expect(() => steps.continue({ messages: [] })).toThrow("Missing OMP result");
	steps.remember(done);
	steps.continue({ messages: [{ role: "user", content: "previous request", timestamp: 1 }] });
	expect((await reply).content).toEqual(done.content);
	expect(steps.inbox().content).toEqual([{ type: "text", text: "No new OMP mail" }]);
});

test("a disconnected queued writer never executes", async () => {
	const steps = new Steps();
	const abort = new AbortController();
	const queued = steps.request("write", {}, abort.signal);
	abort.abort();
	const step = steps.next();
	expect((await queued).isError).toBeTrue();
	steps.end({ text: "stopped" });
	expect(await step).toEqual({ text: "stopped" });
});

test("include shared task context and all new follow-ups once, not the previous native answer", () => {
	const context: Context = {
		systemPrompt: ["⁂ Role\nAuthor\n⁂ Context\nshared.txt"],
		messages: [{ role: "user", content: "previous instruction", timestamp: 1 }, {
			role: "assistant", content: [{ type: "text", text: "old answer" }], timestamp: 2, stopReason: "stop", provider: "omnigent",
			model: "agy", api: "omnigent-native", usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		}, { role: "user", content: "one", timestamp: 3 }, { role: "user", content: "two", timestamp: 4 }],
	};
	const followUp = assignment(context, false);
	expect(followUp.prompt).toContain("one\n\ntwo");
	expect(followUp.prompt).toContain("shared.txt");
	expect(followUp.prompt).not.toContain("old answer");
	const handoff = assignment(context, true);
	expect(handoff.brief.content[0]).toMatchObject({ text: expect.stringContaining("old answer") });
	expect(handoff.key).toBe(followUp.key);
});

test("an idle worker sees its new agent message directly even when its role requires a brief", () => {
	const context: Context = {
		systemPrompt: ["⁂ Role\n" + "Project conventions. ".repeat(120)],
		messages: [{
			role: "assistant", content: [{ type: "text", text: "previous reply" }], timestamp: 1, stopReason: "stop",
			provider: "omnigent", model: "haiku", api: "omnigent-native", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
				totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		}, { role: "user", attribution: "agent", content: "<irc>Report the remaining failures</irc>", timestamp: 2 }],
	};
	const next = assignment(context, false);
	expect(next.prompt).toContain("Report the remaining failures");
	expect(next.prompt).not.toContain("previous reply");
	expect(next.prompt).not.toContain("Project conventions.");
	expect(next.prompt).toContain("omp__brief");
	expect(JSON.stringify(next.brief)).toContain("Project conventions.");
	for (const content of ["<irc>hidden\x1b[2J</irc>", "large ".repeat(400).trim()]) {
		context.messages[1] = { role: "user", attribution: "agent", content, timestamp: 3 };
		const guarded = assignment(context, false);
		expect(guarded.prompt).not.toContain(content);
		expect(guarded.brief.content[0]).toMatchObject({ text: expect.stringContaining(content) });
	}
});

test("parent steers keep the escaped assignment and replay key, not the wait notification", () => {
	const notice = "[Wait interrupted by message]\n";
	for (const [detail, inline] of [
		["Report the result.", true], ["Context. ".repeat(500), true], ["Private\x1b[2J", false], ["Large. ".repeat(1300), false],
	] as const) {
		const envelope = `<irc from="parent" agent="Main">\n${detail}&lt;/irc&gt;\n</irc>`;
		const user = { role: "user" as const, attribution: "agent" as const, content: notice + envelope, timestamp: 2 };
		const unmarked = assignment({ messages: [user] }, false);
		expect(JSON.stringify(unmarked.brief)).toContain("[Wait interrupted by message]");
		const context: Context = { messages: [{ ...user, parentIrc: { from: "Main", body: `${detail}</irc>` } }] };
		const next = continuation(context, [], "previous");
		expect(next.key).toBe(unmarked.key);
		expect(next.prompt.includes(envelope)).toBe(inline);
		expect(next.prompt.includes("First call omp__brief")).toBe(!inline);
		expect(next.brief.content[0]).toMatchObject({ text: expect.stringContaining(envelope) });
		expect(JSON.stringify(next)).not.toContain("[Wait interrupted by message]");
		expect(() => continuation(context, [], unmarked.key)).toThrow("replay");
	}
});

test("the first follow-up after interruption cannot concatenate or replay an earlier request", () => {
	const context: Context = { messages: [{ role: "user", timestamp: 4, content: "original task" }] };
	const { key } = assignment(context, false);
	expect(() => continuation(context, [], key)).toThrow("replay");
	context.messages.push({ role: "user", timestamp: 9, content: "finish the review", attribution: "agent" });
	const next = continuation(context, [], key);
	expect(next.prompt).toContain("finish the review");
	expect(JSON.stringify(next.brief)).not.toContain("original task");
});

test("a native subagent never inherits the host file-tool base from OMP's role", () => {
	const context: Context = {
		systemPrompt: ["⁂ Role\nCheck the ledger.\n⁂ Coop\n# Working Directory\nFile tools resolve relative paths against `/host/parent`, inherited from the agent that spawned you; `cd` in bash does not change that.\nAssignment names another directory, checkout, worktree, or workspace? Use absolute paths inside it for every path-like field, overriding \"Prefer relative paths\".\n# Peers\nMessage Reviewer."],
		messages: [{ role: "user", content: "Check the file. Keep /reference as plain text.", timestamp: 1 }],
	};
	const text = JSON.stringify(assignment(context, true).brief);
	expect(text).not.toContain("/host/parent");
	for (const retained of ["Check the ledger.", "Message Reviewer.", "Keep /reference as plain text."]) expect(text).toContain(retained);
});

test("deliver skills and project rules, not host-only commands, and refresh changed guidance", () => {
	const context: Context = {
		systemPrompt: [
			"Generic boilerplate\n⁂ Runtime\n# Skills & Rules\nreview-style\n# Internal URLs\nskill://\n# Tool Commands\nbuild_signature\n⁂ Tool Policy\nMore boilerplate",
			"<project-context>Use the fixture config.</project-context>", "⁂ Custom\nNo outside writes.",
		],
		messages: [{ role: "user", content: "Check this fixture", timestamp: 11 }],
	};
	const first = assignment(context, true);
	for (const feature of ["review-style", "omp__skill", "Use the fixture config.", "No outside writes."]) {
		expect(first.prompt).toContain(feature);
	}
	expect(first.prompt).not.toContain("boilerplate");
	expect(first.prompt).not.toContain("build_signature");
	expect(assignment(context, false, "main", first.guidance).prompt).not.toContain("review-style");
	const changed = { ...context, systemPrompt: [...context.systemPrompt!, "New rule: import from core"] };
	expect(assignment(changed, false, "main", first.guidance).prompt).toContain("New rule: import from core");
});

test("a restarted session can recover its private frontier, not a sibling's or another workspace's", () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-state-"));
	const previous = process.env.OMP_OMNIGENT_STATE_DIR;
	process.env.OMP_OMNIGENT_STATE_DIR = dir;
	try {
		const store = new Store("/workspace", "author");
		store.save({ binding: { workspace: "/workspace", id: "a".repeat(32), url: "local", host: "host", route: { harness: "claude-native", model: "haiku" } }, pending: { key: "request", cursor: "previous" } });
		expect(statSync(store.path).mode & 0o777).toBe(0o600);
		expect(new Store("/workspace", "author").load()?.pending?.cursor).toBe("previous");
		expect(new Store("/other", "author").load()).toBeUndefined();
		expect(new Store("/workspace", "reviewer").load()).toBeUndefined();
		store.forget();
		expect(store.load()).toBeUndefined();
	} finally {
		if (previous === undefined) delete process.env.OMP_OMNIGENT_STATE_DIR;
		else process.env.OMP_OMNIGENT_STATE_DIR = previous;
		rmSync(dir, { recursive: true });
	}
});
