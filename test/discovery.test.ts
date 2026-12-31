import { expect, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task";
import { probe } from "../src/discovery";
import { syncAgentFiles } from "../src/agent-files";
import { catalogFor, select } from "../src/models";
import { parseClaude, parseGemini } from "../src/pickers";

const hydrogen = parseGemini("gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)");
const future = parseGemini("gemini-7-argon-high\tGemini Argon (High)\ngemini-7-argon-low\tGemini Argon (Low)");
const poem = { value: "poem", resolvedModel: "claude-poem-6-1", displayName: "Poem 6.1", supportedEffortLevels: ["medium", "high"] };
const first = parseClaude([poem, { value: "claude-poem-5", resolvedModel: "claude-poem-5", displayName: "Poem 5", overflow: true }]);
const next = parseClaude([{ ...poem, displayName: "Poem 6.2", resolvedModel: "claude-poem-6-2" }]);

test("a picker refresh adds new native roles and drops removed versions from task discovery and model selection", async () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "omp-roles-"));
	const directory = join(root, "agents");
	async function roles() {
		const result = await discoverAgents(root, root, { explicit: [root], mode: "explicit-only", configured: [], configuredLevel: "user" });
		return new Map(result.agents.map(a => [a.name, a.model]));
	}
	try {
		const old = catalogFor(hydrogen, first);
		syncAgentFiles(directory, old.profiles);
		const prior = await roles();
		expect(prior.get("omni-hydrogen")).toEqual(["omnigent/hydrogen:medium"]);
		expect(prior.get("omni-poem5")).toEqual(["omnigent/poem5"]);
		expect(old.selector("omni-poem5")?.level).toBe("off");
		expect(() => old.selector("omni-poem5:high")).toThrow("no adjustable effort");
		expect(select(old.get("poem5"), undefined, { windows: [] }).level).toBeUndefined();
		const fresh = catalogFor(future, next);
		syncAgentFiles(directory, fresh.profiles);
		const live = await roles();
		expect(live.get("omni-argon")).toEqual(["omnigent/argon:low"]);
		expect(live.get("omni-poem62")).toEqual(["omnigent/poem62:medium"]);
		expect(fresh.models.find(m => m.id === "argon")?.thinking?.efforts).toEqual([ThinkingLevel.Low, ThinkingLevel.High]);
		expect(fresh.get("poem").target).toBe("claude-poem-6-2");
		expect(fresh.get("poem62").pin).toBeTrue();
		expect(fresh.selector("omni-argon:high")?.level).toBe(ThinkingLevel.High);
		expect(() => fresh.selector("omni-argon:medium")).toThrow("Supported: low, high");
		for (const id of ["hydrogen", "poem5", "poem61", "auto", "agy", "claude"]) {
			expect(live.has(`omni-${id}`)).toBeFalse();
			expect(fresh.selector(`omni-${id}`)).toBeUndefined();
			expect(fresh.models.some(m => m.id === id)).toBeFalse();
			expect(fresh.help()).not.toContain(`omni-${id} ·`);
		}
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("concurrent AGY generations keep distinct targets; a default alias cannot outlive its model", () => {
	const gemini = parseGemini("gemini-4-neon-medium\tGemini Neon (Medium)\ngemini-5-neon-low\tGemini Neon (Low)");
	const opus = { ...poem, value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" };
	const catalog = catalogFor(gemini, parseClaude([opus]));
	expect(catalog.get("neon").target).toBe("gemini-4-neon");
	expect(catalog.get("gemini-5-neon").target).toBe("gemini-5-neon");
	expect(catalog.get("auto").levels).toEqual(["medium"]);
	const updated = catalogFor(gemini, parseClaude([{ ...opus, resolvedModel: "claude-opus-5-7", displayName: "Opus 5.7" }]));
	expect(updated.get("opus57").target).toBe("claude-opus-5-7");
	for (const role of ["omni-opus56", "omni-claude", "omni-auto"]) expect(updated.selector(role)).toBeUndefined();
});

test("temporary failures preserve only the failed picker; a successful empty list clears it", async () => {
	const initial = await probe(undefined, async () => hydrogen, async () => first);
	const offline = async () => { throw new Error("CLI login unavailable"); };
	const changed = await probe(initial, offline, async () => next);
	expect(changed.gemini).toEqual(hydrogen);
	expect(changed.claude).toEqual(next);
	expect(changed.notes.join()).toContain("agy");
	const recovered = await probe(changed, async () => future, offline);
	expect(recovered.gemini).toEqual(future);
	expect(recovered.claude).toEqual(next);
	expect(recovered.notes.join()).toContain("Claude Code");
	const empty = await probe(recovered, async () => [], async () => []);
	expect(catalogFor(empty.gemini, empty.claude).models).toEqual([]);
	expect(empty.notes).toEqual([]);
});
