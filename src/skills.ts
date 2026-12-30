import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Result } from "./bridge";
import { failure } from "./steps";

// Only the already-selected session catalog. No URL resolver, project discovery,
// skill hooks, scripts, unlisted skills or traversal through symlinked references.
export function skillReader(skills: ExtensionContext["skills"]) {
	return (url: string): Result => {
		const match = /^skill:\/\/([a-zA-Z0-9_-]+)(?:\/((?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][\w.-]*\.md))?$/.exec(url);
		const skill = match && skills.find(s => s.name === match[1] && !s.hide);
		if (!skill || basename(skill.filePath) !== "SKILL.md") return failure("Unknown or unavailable OMP skill");
		try {
			const base = realpathSync(skill.baseDir);
			if (skill.containRoot && relative(realpathSync(skill.containRoot), base).startsWith("..")) return failure("Skill outside plugin");
			const path = join(base, match[2] ?? "SKILL.md");
			if (realpathSync(path) !== path) return failure("Symlinked skill files are unavailable");
			const fd = openSync(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
			try {
				const info = fstatSync(fd);
				if (!info.isFile() || info.size > 256 * 1024 || info.nlink !== 1) return failure("Unsupported skill file");
				return { content: [{ type: "text", text: readFileSync(fd, "utf8") }], isError: false };
			} finally { closeSync(fd); }
		} catch { return failure("Unavailable skill file"); }
	};
}
