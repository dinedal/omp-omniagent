import { expect, spyOn, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogFor, planRoute, routeFor, select } from "../src/models";
import { claudeQuota, geminiUsage } from "../src/quota";

const basic = ["low", "medium", "high"];
const gemini = [...basic, "xhigh"];
const claude = [...gemini, "max"];
const { effortFor, models, selector, taskAgent, get, help } = catalogFor([
	{ family: "neon", model: "gemini-4-neon", label: "Gemini Neon", levels: gemini, primary: true },
	{ family: "helium", model: "gemini-helium", label: "Gemini Helium", levels: gemini, primary: true },
	{ family: "carbon", model: "gemini-4-carbon", label: "Gemini Carbon", levels: basic, primary: true },
], [
	{ family: "opus", model: "claude-opus-5-6", label: "Opus 5.6", levels: claude, primary: true },
	{ family: "opus", model: "claude-opus-5-5", label: "Opus 5.5", levels: claude, primary: false },
	{ family: "fable", model: "claude-fable-5-2", label: "Fable 5.2", levels: claude, primary: true },
	{ family: "sonnet", model: "claude-sonnet-5-6", label: "Sonnet 5.6", levels: claude, primary: true },
	{ family: "haiku", model: "claude-haiku-5-5", label: "Haiku 5.5", levels: claude, primary: true },
]);

function limits(weekly: number, short?: number, reset?: string) {
	return geminiUsage(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [
		{ name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 0 }] },
		{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: weekly },
			{ window: "5h", remaining_fraction: short, reset_time: reset }] },
	] } } }));
}

test("automatic dispatch respects both Gemini limits, not agy's third-party bucket", () => {
	expect(select(get("auto"), undefined, limits(1, 0.01))).toMatchObject({ target: "gemini-4-neon", level: "medium" });
	for (const state of [limits(0, 1), limits(1, 0), limits(0)]) {
		expect(select(get("auto"), undefined, state)).toMatchObject({ target: "claude-opus-5-6", level: "medium" });
		expect(select(get("auto"), "low", state)).toMatchObject({ target: "claude-opus-5-6", level: "low" });
		for (const id of ["agy", "neon", "helium", "carbon"]) expect(() => select(get(id), "low", state)).toThrow("exhausted");
	}
	for (const state of [limits(1), limits(1, -1), limits(1, 0, "2020-01-01T00:00:00Z")]) {
		expect(() => select(get("auto"), "low", state)).toThrow("Cannot determine");
		expect(select(get("agy"), "off", state).level).toBe("low");
	}
});

test("OMP and direct routes agree on medium defaults without overriding explicit effort or test profiles", () => {
	const available = limits(1, 1);
	for (const [id, target] of [["agy", "gemini-4-neon"], ["neon", "gemini-4-neon"], ["carbon", "gemini-4-carbon"],
		["claude", "claude-opus-5-6"], ["opus", "claude-opus-5-6"], ["auto", "gemini-4-neon"]]) {
		expect(models.find(m => m.id === id)?.thinking?.defaultLevel).toBe(ThinkingLevel.Medium);
		expect(select(get(id), undefined, available)).toMatchObject({ target, level: "medium" });
		expect(select(get(id), "high", available)).toMatchObject({ target, level: "high" });
	}
	for (const [id, target] of [["helium", "gemini-helium"], ["haiku", "claude-haiku-5-5"], ["sonnet", "claude-sonnet-5-6"]]) {
		expect(select(get(id), undefined, available)).toMatchObject({ target, level: "low" });
	}
});

test("Claude defaults to exactly subscription-backed Opus 5.6 even if the host alias changes", async () => {
	const previous = process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	const dir = await mkdtemp(join(tmpdir(), "omp-opus-"));
	process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = join(dir, "empty");
	const catalog = spyOn(globalThis, "fetch");
	try {
		const signal = AbortSignal.timeout(2_000);
		const opus = { id: "opus", model: "claude-opus-5-6", source: { kind: "subscription" } };
		const other = [{ ...opus, model: "claude-opus-5-7" }, { ...opus, source: { kind: "api" } }];
		catalog.mockResolvedValueOnce(Response.json({ models: other }));
		await expect(routeFor(await planRoute(get("claude"), undefined, signal), "host", signal)).rejects.toThrow("subscription-backed claude-opus-5-6");
		catalog.mockResolvedValueOnce(Response.json({ models: [...other, opus] }));
		expect(await routeFor(await planRoute(get("claude"), undefined, signal), "host", signal)).toEqual({
			harness: "claude-native", model: "claude-opus-5-6", effort: "medium",
		});
	} finally {
		catalog.mockRestore();
		if (previous === undefined) delete process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
		else process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = previous;
		await rm(dir, { recursive: true });
	}
});

test("Claude pins keep the exact native ID even if the subscription picker changes versions", async () => {
	const fetcher = spyOn(globalThis, "fetch");
	const signal = AbortSignal.timeout(2000);
	const previous = process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	const dir = await mkdtemp(join(tmpdir(), "omp-pins-"));
	process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = join(dir, "empty");
	try {
		for (const [name, id, model, other] of [
			["opus55", "opus", "claude-opus-5-5", "claude-opus-5-6"],
			["opus56", "opus", "claude-opus-5-6", "claude-opus-5-5"],
			["fable", "fable", "claude-fable-5-2", "claude-fable-5-3"],
		]) {
			const api = { id, model, source: { kind: "api" } };
			const row = { id, model: other, source: { kind: "subscription" } };
			fetcher.mockResolvedValueOnce(Response.json({ models: [api, row] }));
			expect(await routeFor(await planRoute(get(name), undefined, signal), "host", signal)).toEqual({
				harness: "claude-native", model, effort: "medium",
			});
			fetcher.mockResolvedValueOnce(Response.json({ models: [row] }));
			expect(await routeFor(await planRoute(get(name), "high", signal), "host", signal)).toEqual({
				harness: "claude-native", model, effort: "high",
			});
			fetcher.mockResolvedValueOnce(Response.json({ models: [api, { ...row, model: `databricks-${model}` }] }));
			await expect(routeFor(await planRoute(get(name), undefined, signal), "host", signal)).rejects.toThrow("subscription-backed");
		}
	} finally {
		fetcher.mockRestore();
		if (previous === undefined) delete process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
		else process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = previous;
		await rm(dir, { recursive: true, force: true });
	}
});

test("worker selectors are permitted agent kinds; malformed efforts fail instead of silently lowering", () => {
	for (const value of ["Sonnet:Medium", "omnigent/sonnet:medium", "omni-sonnet:medium"]) {
		expect(selector(value)?.canonical).toBe("omni-sonnet:medium");
	}
	expect(selector("carbon:high")?.canonical).toBe("omni-carbon:high");
	expect(selector("omni-carbon:medium")?.level).toBe(ThinkingLevel.Medium);
	expect(() => effortFor("omni-carbon", "xhigh")).toThrow(/Supported: low, medium, high\./);
	expect(selector("fable")?.canonical).toBe("omni-fable");
	expect(selector("omni-fable")?.level).toBe(ThinkingLevel.Medium);
	expect(selector("omnigent/fable:max")?.canonical).toBe("omni-fable:max");
	expect(selector("opus55")?.canonical).toBe("omni-opus55");
	expect(selector("open56:medium")?.canonical).toBe("omni-opus56:medium");
	expect(selector("omnigent/opus56:high")?.canonical).toBe("omni-opus56:high");
	expect(selector("omni-auto")?.level).toBe(ThinkingLevel.Medium);
	expect(selector("omni-claude:max")?.level).toBe(ThinkingLevel.Max);
	expect(selector("reviewer:high")).toBeUndefined();
	expect(effortFor("omni-agy", " XHIGH ")).toBe("xhigh");
	expect(effortFor("omni-claude", "auto")).toBe("auto");
	expect(() => effortFor("omni-neon", "max")).toThrow(/Supported: low, medium, high, xhigh/);
	for (const value of ["omni-auto:max", "omni-agy:", "haiku:mdeium", "opus:low:high"]) {
		expect(() => selector(value)).toThrow(/Supported/);
	}
});

test("task routing accepts provider spellings but never drops an explicit effort or takes over non-Omni roles", () => {
	for (const agent of ["omni-carbon:high", "carbon:high", "omnigent/carbon:high"]) {
		expect(taskAgent({ agent })).toBe("omni-carbon:high");
	}
	expect(taskAgent({ agent: "omni-carbon" })).toBe("omni-carbon");
	expect(taskAgent({ agent: "omnigent/opus55" })).toBe("omni-opus55");
	expect(taskAgent({ agent: "reviewer:high" })).toBeUndefined();
	expect(taskAgent({ agent: "scout", isolated: true })).toBeUndefined();
	expect(taskAgent({ agent: "reviewer:high", model: "omnigent/helium" })).toBeNull();
	expect(() => taskAgent({ agent: "omni-carbon", effort: "high" })).toThrow("omni-carbon:high");
	expect(() => taskAgent({ agent: "omni-claude", model: "omnigent/carbon" })).toThrow("tasks[].agent");
	expect(() => taskAgent({ agent: "omni-carbon:xhigh" })).toThrow("Supported: low, medium, high");
	expect(() => taskAgent({ agent: "omni-carbon-high" })).toThrow("omni_transcript");
	expect(() => taskAgent({ agent: "omnigent/helium" }, true)).toThrow("isolation");
});

test("explicit task and agent URL requests never silently exceed the worker's inherited effort", () => {
	for (const role of ["omni-carbon", "omni-fable"]) {
		const high = `${role}:high`;
		const cap = ThinkingLevel.Medium;
		expect(() => taskAgent({ agent: high }, false, cap)).toThrow(`${high} would run at medium`);
		expect(() => selector(high, cap)).toThrow("task.capEffortAtParent");
		expect(() => effortFor(role, "high", cap)).toThrow(`${high} would run at medium`);
		expect(taskAgent({ agent: high }, false, ThinkingLevel.High)).toBe(high);
		expect(selector(high)?.level).toBe(ThinkingLevel.High);
		expect(effortFor(role, "high", ThinkingLevel.High)).toBe("high");
		expect(effortFor(role, "low", cap)).toBe("low");
		expect(effortFor(role, "auto", cap)).toBe("auto");
		expect(taskAgent({ agent: role }, false, cap)).toBe(role);
		expect(selector(`${role}:low`, ThinkingLevel.Minimal)?.level).toBe(ThinkingLevel.Low);
	}
	expect(help(ThinkingLevel.Medium)).toMatch(/omni-carbon .*default medium · low, medium\n/);
	expect(help(ThinkingLevel.High)).toMatch(/omni-fable .*default medium · low, medium, high\n/);
	expect(help(ThinkingLevel.Off)).toMatch(/omni-carbon .*default low · low\n/);
	expect(help()).toMatch(/omni-fable .*low, medium, high, xhigh, max/);
});

test("only offered effort/model pairs reach the harness", () => {
	expect(select(get("neon"), "xhigh", limits(1, 1)).level).toBe("xhigh");
	expect(() => select(get("agy"), "max", limits(1, 1))).toThrow("does not offer");
	expect(() => select(get("carbon"), "xhigh", limits(1, 1))).toThrow("does not offer");
	expect(() => select(get("carbon"), "high", limits(1, 0))).toThrow("exhausted");
	expect(() => get("invalid")).toThrow("Unknown");
});

test("reject a Claude API or gateway route even when its alias matches", async () => {
	const catalog = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ models: [
		{ id: "haiku", model: "claude-haiku-5-5", source: { kind: "api" } },
	] }));
	const previous = process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	delete process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	try {
		await expect(routeFor(select(get("haiku"), "low", { windows: [] }), "host", AbortSignal.timeout(2_000))).rejects.toThrow("subscription-backed");
	} finally {
		catalog.mockRestore();
		if (previous !== undefined) process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = previous;
	}
});

test("only fresh Claude status-line snapshots supply subscription limits", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-quota-"));
	const path = join(dir, "status.json");
	const previous = process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
	process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = path;
	try {
		expect((await claudeQuota()).available).toBeUndefined();
		await writeFile(path, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 100 }, seven_day: { used_percentage: 40 } } }));
		const report = await claudeQuota();
		expect(report.available).toBe(false);
		expect(report.windows[1].remaining).toBe(0.6);
		await writeFile(path, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 20 } } }));
		const partial = await claudeQuota();
		expect(partial.available).toBeUndefined();
		expect(partial.reason).toBe("Unknown: 5h");
		expect(partial.windows).toHaveLength(1);
		await utimes(path, 0, 0);
		expect((await claudeQuota()).available).toBeUndefined();
	} finally {
		if (previous === undefined) delete process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
		else process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH = previous;
		await rm(dir, { recursive: true });
	}
});
