import { expect, test } from "bun:test";
import { resolutionIds, Snapshots } from "../src/dispatch";
import { imageHint } from "../src/images";

const baseSha = "a".repeat(40), headSha = "b".repeat(40), treeSha = "c".repeat(40);
const base = { root: "/project", manifests: [], info: { baseSha, headSha: baseSha, treeSha: "d".repeat(40), inputs: "root" } };
const seed = { ...base, info: { ...base.info, headSha, treeSha, patchSha256: "e".repeat(64) } };
const verify = (head: string, tree: string) => `Before editing, verify \`git rev-parse HEAD\` equals ${head} and \`git rev-parse HEAD^{tree}\` equals ${tree}. Stop on mismatch.`;

test("a normalized farm task recovers only its exact registered HEAD and tree, never the newest snapshot", () => {
	const refs = new Snapshots();
	const frozen = refs.register("parent", seed);
	const original = refs.register("parent", base);
	const ref = frozen.info.ref;
	const choose = (task: string, context = "") => refs.forTask("parent", undefined, context, task);
	expect(choose(verify(headSha, treeSha))).toBe(frozen);
	expect(choose(verify(baseSha, base.info.treeSha))).toBe(original);
	expect(choose("Resolve the changes", `# Resolution\nPinned snapshot ${ref}; earlier workers made no edits.`)).toBe(frozen);
	expect(choose(`Review\nOmni-Snapshot: ${ref}`)).toBe(frozen);
	expect(choose("Review", `Omni-Snapshot: ${ref}`)).toBe(frozen);
	expect(choose(`Study old commit ${baseSha}`, "Compare snapshots. No changes.")).toBeUndefined();
	expect(refs.register("parent", { ...seed, info: { ...seed.info, headSha: "f".repeat(40) } }).info.headSha).toBe(headSha);
	expect(() => choose(verify(baseSha, treeSha))).toThrow("No registered snapshot");
	expect(() => refs.forTask("parent", ref, "", verify(headSha, "0" + treeSha.slice(1)))).toThrow(`treeSha=${treeSha}`);
	expect(() => refs.forTask("parent", ref, `Omni-Snapshot: ${original.info.ref}`, "Review")).toThrow("Conflicting");
	expect(() => choose("Review", `Pinned snapshot ${ref}\nPinned snapshot ${original.info.ref}`)).toThrow("Conflicting");
	expect(() => choose("Review", "Omni-Snapshot: bad")).toThrow("expired");
	expect(() => refs.forTask("another", ref, "", "Review")).toThrow("expired");
	expect(() => refs.forTask("another", undefined, "", verify(headSha, treeSha))).toThrow("No registered snapshot");
	refs.clear();
	expect(() => choose(`Review\nOmni-Snapshot: ${ref}`)).toThrow("expired");
});

test("only explicit conflict directives select retained inputs and reject ambiguous text", () => {
	const a = "a".repeat(16), b = "b".repeat(16);
	expect(resolutionIds("Ordinary author", `Discuss Omni-Resolve: ${a}`)).toEqual([]);
	expect(resolutionIds(`Resolver\nOmni-Resolve: ${b} ${a}`, `Omni-Resolve: ${b}\nResolve both.`)).toEqual([a, b]);
	for (const bad of ["", "Writer", `${a},${b}`, `${a} ../foreign`]) {
		expect(() => resolutionIds("", `Omni-Resolve: ${bad}\nRead inputs.`)).toThrow(/work IDs/);
	}
});

test("Claude dependency guidance never suggests a bare build without a supported manifest set", () => {
	for (const files of [[], ["pyproject.toml"], ["package.json"], ["bun.lock"]]) expect(imageHint(files, "pin")).toContain("Skip omni_image");
	for (const files of [["uv.lock", "pyproject.toml"], ["requirements.txt"], ["package.json", "package-lock.json"], ["package.json", "bun.lock"]]) {
		expect(imageHint(files, "pin")).toContain("--action build --ref pin");
	}
});
