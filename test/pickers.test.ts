import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyProbe, parseClaude, parseGemini } from "../src/pickers";

test.skipIf(process.platform !== "darwin")("metadata probes cannot load hooks or launch commands, even via a linked CLI", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-probe-"));
	const cli = join(dir, "agy");
	const which = spyOn(Bun, "which").mockReturnValue(cli);
	try {
		symlinkSync("/bin/bash", cli);
		writeFileSync(join(dir, "hooks.json"), "{}");
		writeFileSync(join(dir, "settings.json"), "{}");
		const stdout = await agyProbe(["--noprofile", "--norc", "-c", `
			if [[ -r "$1/hooks.json" ]]; then echo hooks; fi
			/usr/bin/touch "$1/launched" 2>/dev/null
			[[ -r "$1/settings.json" ]] && echo settings
		`, "probe", dir], { timeout: 3000, maxBuffer: 1024 });
		expect(stdout.trim()).toBe("settings");
		expect(existsSync(join(dir, "launched"))).toBeFalse();
	} finally {
		which.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agy groups future models by exact base and advertises only listed efforts", () => {
	const rows = ["gemini-pro-orchestrator-neon\tOrchestrator (Neon)", "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
		"gemini-7-argon-high\tGemini Argon (High)", "gemini-helium-xhigh\tGemini Helium (XHigh)",
		"gemini-7-argon-low\tGemini Argon (Low)"];
	expect(parseGemini(rows.join("\n"))).toEqual([
		{ model: "gemini-7-argon", family: "argon", label: "Gemini Argon", primary: true, levels: ["low", "high"] },
		{ model: "gemini-helium", family: "helium", label: "Gemini Helium", primary: true, levels: ["xhigh"] },
	]);
	expect(parseGemini(rows.slice(0, 2).join("\n"))).toEqual([]);
});

const current = { value: "lyric", resolvedModel: "claude-lyric-7-1", displayName: "Lyric 7.1",
	supportsEffort: true, supportedEffortLevels: ["max", "low", "xhigh"] };

test("Claude preserves selectable overflow pins independently of current aliases", () => {
	const pins = ["opus", "sonnet"].map(family => ({ value: `claude-${family}-5-5`, resolvedModel: `claude-${family}-5-5`,
		displayName: family === "opus" ? "Opus 5.5" : "Sonnet 5.5", overflow: true, supportsEffort: true, supportedEffortLevels: ["medium"] }));
	const haiku = { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", overflow: true };
	expect(parseClaude([{ ...current, value: "default" }, current, ...pins, haiku])).toEqual([
		{ model: "claude-lyric-7-1", family: "lyric", label: "Lyric 7.1", primary: true, levels: ["low", "xhigh", "max"] },
		{ model: "claude-opus-5-5", family: "opus", label: "Opus 5.5", primary: false, levels: ["medium"] },
		{ model: "claude-sonnet-5-5", family: "sonnet", label: "Sonnet 5.5", primary: false, levels: ["medium"] },
		{ model: haiku.value, family: "haiku", label: "Haiku 4.5", primary: false, levels: [] },
	]);
	expect(parseClaude([{ ...current, disabled: true }])).toEqual([]);
	expect(parseClaude([])).toEqual([]);
});

test("malformed catalogs fail instead of silently removing models or rendering untrusted text", () => {
	for (const text of ["login required", "gemini-4-carbon-low\tGemini Carbon (High)", "gemini-4-carbon-low\tGemini \x1b[31m (Low)"]) {
		expect(() => parseGemini(text)).toThrow("Invalid native model catalog");
	}
	for (const rows of [null, {}, [current, {}], [{ ...current, displayName: "Lyric\n7" }],
		[{ ...current, resolvedModel: "claude-lyric-7/../" }], [{ ...current, supportedEffortLevels: ["unknown"] }]]) {
		expect(() => parseClaude(rows)).toThrow("Invalid native model catalog");
	}
});
