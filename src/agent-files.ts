import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { identity } from "./store";

type Profile = { id: string; name: string; level?: string };

function render(file: string, { id, name, level }: Profile) {
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || file.length > 255) throw new Error(`Invalid agent id: ${id}`);
	if (level !== undefined && !/^(off|minimal|low|medium|high|xhigh|max)$/.test(level)) {
		throw new Error(`Invalid agent effort: ${level}`);
	}
	const label = name.replace(/[\s\p{Cc}]+/gu, " ").trim().replace(" · ", " with ");
	const description = `${label}${level ? ` at ${level} effort` : ""}. Private checkout of active omni_target or committed HEAD. Use repo-relative paths. Manual pin: omni-${id}[:effort]@ref.`;
	const body = `name: omni-${id}
description: ${JSON.stringify(description)}
model: omnigent/${id}${level ? `:${level}` : ""}
---
Work in your private checkout with native tools. Use omp__skill for listed skills and omp__ tools for coordination. Report changes, checks and blockers. OMP owns integration.
`;
	return `---\n# omp-omniagent: ${identity(file, body)}\n${body}`;
}

export function syncAgentFiles(directory: string, profiles: readonly Profile[]): { changed: boolean; conflicts: string[] } {
	const wanted = new Map<string, string>();
	for (const profile of profiles) {
		const file = `omni-${profile.id}.md`;
		if (wanted.has(file)) throw new Error(`Duplicate agent: ${file}`);
		wanted.set(file, render(file, profile));
	}

	directory = resolve(directory);
	const parent = dirname(directory);
	if (realpathSync(parent) !== parent) throw new Error("Unsafe Omnigent agents directory");
	const dir = lstatSync(directory, { throwIfNoEntry: false });
	if (!dir) mkdirSync(directory);
	else if (!dir.isDirectory()) throw new Error("Unsafe Omnigent agents directory");

	let changed = false;
	const conflicts: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const file = entry.name;
		if (!/^omni-[a-z0-9-]+\.md$/.test(file)) continue;
		const path = join(directory, file);
		const next = wanted.get(file);
		wanted.delete(file);
		const current = entry.isFile() ? readFileSync(path, "utf8") : "";
		if (current === next) continue;
		// Bind ownership to both filename and content so copies and edits survive pruning.
		const mark = /^---\n# omp-omniagent: ([a-f0-9]{64})\n/.exec(current);
		if (!mark || mark[1] !== identity(file, current.slice(mark[0].length))) {
			if (next || mark) conflicts.push(file);
			continue;
		}
		if (!next) unlinkSync(path);
		else {
			const temp = join(directory, `.${randomUUID()}.tmp`);
			writeFileSync(temp, next, { flag: "wx" });
			try { renameSync(temp, path); }
			catch (error) { unlinkSync(temp); throw error; }
		}
		changed = true;
	}
	for (const [file, text] of wanted) {
		try {
			writeFileSync(join(directory, file), text, { flag: "wx" });
			changed = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			conflicts.push(file);
		}
	}
	return { changed, conflicts: conflicts.sort() };
}
