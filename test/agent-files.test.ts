import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncAgentFiles } from "../src/agent-files";

let root: string, agents: string;
beforeEach(() => {
	root = mkdtempSync(join(realpathSync(tmpdir()), "omp-agent-files-"));
	agents = join(root, "agents");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const future = { id: "hydrogen-2", name: "Antigravity · Gemini Hydrogen", level: "high" };
const plain = { id: "novel", name: 'Claude Code · Novel "beta": #1\n---\nmodel: other' };

test("new profiles produce native roles with their own default effort or no effort", () => {
	syncAgentFiles(agents, [plain]);
	expect(syncAgentFiles(agents, [plain, future])).toEqual({ changed: true, conflicts: [] });
	for (const [id, model] of [[plain.id, "omnigent/novel"], [future.id, "omnigent/hydrogen-2:high"]]) {
		const [, yaml, prompt] = readFileSync(join(agents, `omni-${id}.md`), "utf8").split("---\n");
		expect(Bun.YAML.parse(yaml)).toEqual({ name: `omni-${id}`, model,
			description: expect.stringContaining(id === plain.id ? 'Novel "beta": #1' : "Hydrogen at high effort") });
		expect(prompt).toStartWith("Work in your private checkout");
	}
});

test("unchanged files stay untouched and updates replace rather than rewrite the old inode", () => {
	const path = join(agents, "omni-hydrogen-2.md"), copy = join(root, "old");
	syncAgentFiles(agents, [future]);
	utimesSync(path, 1, 1);
	expect(syncAgentFiles(agents, [future])).toEqual({ changed: false, conflicts: [] });
	expect(statSync(path).mtimeMs).toBe(1000);
	linkSync(path, copy);
	syncAgentFiles(agents, [{ ...future, level: "low" }]);
	expect(readFileSync(path, "utf8")).toContain("model: omnigent/hydrogen-2:low\n");
	expect(readFileSync(copy, "utf8")).toContain("model: omnigent/hydrogen-2:high\n");
});

test("authoritative removals prune only unmodified generated files, including an empty catalog", () => {
	syncAgentFiles(agents, [future, plain, { id: "old", name: "Retiring" }]);
	const override = join(agents, "omni-novel.md"), other = join(agents, "local.md");
	const edited = readFileSync(override, "utf8") + "Custom instructions\n";
	writeFileSync(override, edited);
	writeFileSync(other, "local");
	expect(syncAgentFiles(agents, [future, plain])).toEqual({ changed: true, conflicts: ["omni-novel.md"] });
	expect(existsSync(join(agents, "omni-old.md"))).toBe(false);
	expect(syncAgentFiles(agents, []).changed).toBe(true);
	expect(existsSync(join(agents, "omni-hydrogen-2.md"))).toBe(false);
	expect(readFileSync(override, "utf8")).toBe(edited);
	expect(readFileSync(other, "utf8")).toBe("local");
});

test("user files and symlinks override only their own roles without touching their targets", () => {
	syncAgentFiles(agents, [future]);
	const path = join(agents, "omni-hydrogen-2.md"), target = join(root, "outside");
	renameSync(path, target);
	symlinkSync(target, path);
	const custom = join(agents, "omni-novel.md");
	writeFileSync(custom, "local role");
	expect(syncAgentFiles(agents, [plain, { ...future, level: "max" }, { id: "new", name: "New" }])).toEqual({
		changed: true, conflicts: ["omni-hydrogen-2.md", "omni-novel.md"],
	});
	expect(existsSync(join(agents, "omni-new.md"))).toBe(true);
	syncAgentFiles(agents, []);
	expect(lstatSync(path).isSymbolicLink()).toBe(true);
	expect(readFileSync(target, "utf8")).toContain("model: omnigent/hydrogen-2:high\n");
	expect(readFileSync(custom, "utf8")).toBe("local role");
});

test("directory symlinks cannot redirect creation or pruning", () => {
	const target = join(root, "outside");
	mkdirSync(target);
	syncAgentFiles(target, [plain]);
	symlinkSync(target, agents);
	expect(() => syncAgentFiles(agents + "/", [future])).toThrow("directory");
	expect(() => syncAgentFiles(join(agents, "nested"), [future])).toThrow("directory");
	expect(existsSync(join(target, "omni-novel.md"))).toBe(true);
	expect(existsSync(join(target, "omni-hydrogen-2.md"))).toBe(false);
	expect(existsSync(join(target, "nested"))).toBe(false);
});

test("invalid identifiers and efforts fail before changing the installed catalog", () => {
	syncAgentFiles(agents, [plain]);
	for (const bad of [{ id: "../escape" }, { level: "high\n---" }, { level: "unknown" }]) {
		expect(() => syncAgentFiles(agents, [future, { ...future, id: "bad", ...bad }])).toThrow("Invalid agent");
	}
	expect(existsSync(join(agents, "omni-novel.md"))).toBe(true);
	expect(existsSync(join(agents, "omni-hydrogen-2.md"))).toBe(false);
});
