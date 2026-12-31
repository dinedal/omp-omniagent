import { expect, spyOn, test } from "bun:test";
import { cancelAgy, matchesComposer, sendAgy } from "../src/terminal.ts";

const hint = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
const rule = "─".repeat(110);
const idle = `? for shortcuts${" ".repeat(60)}auto · Gemini Helium · low`;
const helium = "gemini-helium-low";
function seed(text: string, column = 3, footer = idle) {
	return `\x1b[H\x1b[2J${rule}\r\n> \x1b[38;5;245m${text}\x1b[0m\r\n${rule}\r\n${footer}\x1b[2;${column}H\x1b[?25h\x1b[?2004h`;
}

test("accepts only a restored idle agy composer with the cursor before the full hint", () => {
	expect(matchesComposer(seed(hint), helium)).toBe(true);
	for (const frame of [seed(""), seed(hint, 7), seed(`${hint}!`), seed(`${hint}\r\na draft`),
		seed("partial work"), seed(hint, 3, "esc to cancel"), seed(hint, 3, `${idle}\r\n> 1. Yes`),
		seed(hint).slice(7), seed(hint) + "\r\n$ ", seed(hint) + seed("don't touch")]) {
		expect(matchesComposer(frame, helium)).toBe(false);
	}
});

test("Carbon requires the selected family and effort before paste, Enter and cancellation", () => {
	const prompt = "OMP coding task 0123456789: call omp__brief for instructions.";
	for (const [level, other] of [["medium", "high"], ["high", "medium"]]) {
		const model = `gemini-4-carbon-${level}`;
		const footer = idle.replace("Helium · low", `Carbon · ${level}`);
		const frame = seed(hint, 3, footer);
		expect(matchesComposer(frame, model)).toBeTrue();
		expect(matchesComposer(frame, `gemini-4-carbon-${other}`)).toBeFalse();
		expect(matchesComposer(frame, `gemini-4-neon-${level}`)).toBeFalse();
		expect(matchesComposer(seed(hint, 3, footer.replace("Carbon", "Neon")), `gemini-4-neon-${level}`)).toBeTrue();
		expect(matchesComposer(seed(hint, 3, footer.replace("Carbon", "Helium")), model)).toBeFalse();
		const draft = seed(prompt, prompt.length + 3, footer);
		expect(matchesComposer(draft, model, prompt)).toBeTrue();
		expect(matchesComposer(draft, `gemini-4-carbon-${other}`, prompt)).toBeFalse();
		const running = seed(" ".repeat(rule.length - 2), 3, footer.replace("? for shortcuts", "esc to cancel"));
		expect(matchesComposer(running, model, undefined, true)).toBeTrue();
		expect(matchesComposer(running, `gemini-4-carbon-${other}`, undefined, true)).toBeFalse();
	}
});

test("future Gemini models still require the exact family, effort and native override", async () => {
	const frame = seed(hint, 3, idle.replace("Helium", "Argon Pro"));
	expect(matchesComposer(frame, "gemini-7-argon-pro-low")).toBeTrue();
	expect(matchesComposer(frame, "gemini-7-argon-low")).toBeFalse();
	expect(matchesComposer(frame, "gemini-7-argon-pro-high")).toBeFalse();
	const id = "a".repeat(32);
	const fetcher = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ id, model_override: "gemini-8-argon-pro-low" }));
	try {
		await expect(sendAgy(id, "gemini-7-argon-pro-low", "OMP coding task 0123456789: call omp__brief for instructions.",
			AbortSignal.timeout(1000))).rejects.toThrow("model changed");
	} finally { fetcher.mockRestore(); }
});

test("read-only and editing assignments require the exact matching agy mode, footer and hint", () => {
	const plan = "Plan mode: research & plan only (shift+tab to cycle)";
	const footer = idle.replace("auto", "plan");
	expect(matchesComposer(seed(plan, 3, footer), helium, undefined, false, true)).toBeTrue();
	expect(matchesComposer(seed(plan, 3, footer), helium)).toBeFalse();
	expect(matchesComposer(seed(hint), helium, undefined, false, true)).toBeFalse();
	expect(matchesComposer(seed(plan), helium)).toBeFalse();
	expect(matchesComposer(seed(hint, 3, footer), helium, undefined, false, true)).toBeFalse();
	const previous = idle.replace("auto", "accept-edits");
	expect(matchesComposer(seed("Accept-edits mode: file edits auto-approved (shift+tab to cycle)", 3, previous), helium)).toBeFalse();
	expect(matchesComposer(seed("message", 10, previous), helium, "message")).toBeFalse();
	expect(matchesComposer(seed("message", 10, footer), helium, "message")).toBeFalse();
	expect(matchesComposer(seed("message", 10, idle), helium, "message", false, true)).toBeFalse();
});

test("idle follow-up accepts a padded blank row but not a partial repaint, command prompt or moved cursor", () => {
	const blank = " ".repeat(rule.length - 2);
	expect(matchesComposer(seed(blank), helium)).toBeTrue();
	for (const probe of [seed(blank.slice(1)), seed(blank, 4), seed(blank, 3, "auto · Gemini Helium · low"),
		seed(`${blank.slice(1)}x`), seed(`${blank}\r\n${blank}`), seed(`\t${blank.slice(1)}`)]) {
		expect(matchesComposer(probe, helium)).toBeFalse();
	}
});

test("Enter needs a fresh matching paste, not stale transcript text, a menu or an edited chip", () => {
	const prompt = "OMP coding task 0123456789: call omp__brief for instructions.";
	expect(matchesComposer(seed(prompt, prompt.length + 3, "auto · Gemini Helium · low"), helium, prompt)).toBe(true);
	expect(matchesComposer(seed("[Pasted text #1 +2 lines]"), helium, prompt)).toBe(false);
	for (const draft of ["hello world!", "1. Yes", "[Pasted text #1 +8 lines]", "[Pasted text #1 +2 lines] and more"]) {
		expect(matchesComposer(seed(draft), helium, prompt)).toBe(false);
	}
	expect(matchesComposer(seed("hello world") + seed(hint), helium, prompt)).toBe(false);
});

test("only a running agy composer can accept Escape, never a modal, idle prompt, queue or draft", () => {
	const running = idle.replace("? for shortcuts", "esc to cancel");
	const blank = " ".repeat(rule.length - 2);
	expect(matchesComposer(seed(blank, 3, running), helium, undefined, true)).toBeTrue();
	expect(matchesComposer(seed(blank, 3, running), helium)).toBeFalse();
	for (const frame of [seed(blank), seed(blank, 4, running), seed(hint, 3, running), seed("1. Yes", 3, running),
		seed(blank, 3, "esc to cancel"), seed(blank, 3, `Press up to edit queued messages  auto · Gemini Helium · low`)]) {
		expect(matchesComposer(frame, helium, undefined, true)).toBeFalse();
	}
});

test("a late first mirror can finish before cancellation without sending Escape or touching another input", async () => {
	const id = "a".repeat(32);
	const state = { id, runner_online: true, status: "idle", harness: "antigravity-native", model_override: helium, external_session_id: "original" };
	const fetcher = spyOn(globalThis, "fetch");
	try {
		fetcher.mockResolvedValueOnce(Response.json(state)).mockResolvedValueOnce(Response.json({ data: [] }));
		fetcher.mockResolvedValueOnce(Response.json(state)).mockResolvedValueOnce(Response.json({ data: [
			{ role: "assistant", status: "completed" }, { role: "user", content: [{ text: "mine" }] },
		] }));
		await cancelAgy(id, helium, "mine", AbortSignal.timeout(1500), "original");
		expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/items?"))).toHaveLength(2);
		expect(fetcher.mock.calls.some(([url]) => String(url).includes("/terminals"))).toBeFalse();
	} finally { fetcher.mockRestore(); }
});

test("never cancel another operator's message or replacement conversation", async () => {
	const id = "a".repeat(32);
	const state = { id, runner_online: true, status: "running", harness: "antigravity-native", model_override: helium, external_session_id: "original" };
	const fetcher = spyOn(globalThis, "fetch");
	try {
		fetcher.mockResolvedValueOnce(Response.json(state));
		await expect(cancelAgy(id, helium, "mine", AbortSignal.timeout(1000), "different")).rejects.toThrow("conversation");
		fetcher.mockResolvedValueOnce(Response.json(state)).mockResolvedValueOnce(Response.json({ data: [
			{ role: "user", content: [{ text: "another" }] }, { role: "user", content: [{ text: "mine" }] },
		] }));
		await expect(cancelAgy(id, helium, "mine", AbortSignal.timeout(1000), "original")).rejects.toThrow("active agy turn changed");
	} finally { fetcher.mockRestore(); }
});

test("rejects arbitrary targets, commands and paste escapes before connecting", async () => {
	const signal = AbortSignal.abort();
	await expect(sendAgy("../shell", helium, "hi", signal)).rejects.toThrow("Invalid agy session");
	for (const input of ["  /model", "\n!ls", "a\x1b[201~\rb", "a\x03", "a\x9b201~", "\r"]) {
		await expect(sendAgy("a".repeat(32), helium, input, signal)).rejects.toThrow("Expected agy message text");
	}
});
