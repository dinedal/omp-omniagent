import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export interface Pick {
	model: string;
	family: string;
	label: string;
	levels: string[];
	primary: boolean;
}

export function nativeEnv() {
	const { username, homedir: HOME } = userInfo();
	return { PATH: `${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
		USER: username, LOGNAME: username, HOME, SHELL: "/bin/sh" };
}

export function omnigentPython() {
	const env = nativeEnv();
	const cli = Bun.which("omni", env) ?? Bun.which("omnigent", env);
	if (!cli) throw new Error("Install Omnigent with uv in a standard CLI location.");
	return join(dirname(realpathSync(cli)), "python");
}

const efforts = ["low", "medium", "high", "xhigh", "max"];
const maxBuffer = 1 << 20;
const timeout = 15_000;
const run = promisify(execFile);

function invalid(): never {
	throw new Error("Invalid native model catalog");
}

export function parseGemini(stdout: string): Pick[] {
	const picks = new Map<string, Pick>();
	for (const line of stdout.split(/\r?\n/)) {
		if (!line) continue;
		const fields = line.split("\t");
		const [id, name] = fields;
		if (fields.length !== 2 || !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(id) || !name) invalid();
		if (!id.startsWith("gemini-") || /-orchestrator(?:-|$)/.test(id)) continue;
		const model = id.slice(0, id.lastIndexOf("-"));
		const level = id.slice(model.length + 1);
		const family = /^gemini-(?:\d+-)?([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/.exec(model)?.[1];
		const display = /^(Gemini [A-Za-z0-9][A-Za-z0-9. -]{0,63}) \(([A-Za-z]+)\)$/.exec(name);
		if (!family || !efforts.includes(level) || !display || display[2].toLowerCase() !== level) invalid();
		const pick: Pick = picks.get(model) ?? { model, family, label: display[1], primary: true, levels: [] };
		if (pick.label !== display[1]) invalid();
		if (!pick.levels.includes(level)) pick.levels.push(level);
		picks.set(model, pick);
	}
	for (const pick of picks.values()) pick.levels.sort((a, b) => efforts.indexOf(a) - efforts.indexOf(b));
	return [...picks.values()];
}

export function parseClaude(rows: unknown): Pick[] {
	if (!Array.isArray(rows)) invalid();
	const picks = new Map<string, Pick>();
	for (const row of rows) {
		if (!row || typeof row !== "object" || typeof row.value !== "string" || !row.value) invalid();
		if (row.disabled === true || row.isDisabled === true || row.value === "default") continue;
		const { resolvedModel: model, displayName, supportedEffortLevels: levels, supportsEffort, overflow } = row;
		if (typeof model !== "string" || model.length > 128 || typeof displayName !== "string" ||
			(row.disabled !== undefined && row.disabled !== false) || (overflow !== undefined && typeof overflow !== "boolean")) invalid();
		const family = /^claude-([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)-\d+(?:-[a-z0-9]+)*$/.exec(model)?.[1];
		if (!family || !/^[A-Za-z][A-Za-z0-9. -]{0,63}$/.test(displayName)) invalid();
		const label = displayName.replace(/^Claude /, "");
		if (label.toLowerCase().replaceAll(" ", "-").split(/-\d/, 1)[0] !== family) invalid();
		if (supportsEffort !== undefined && typeof supportsEffort !== "boolean") invalid();
		if (levels !== undefined && (!Array.isArray(levels) || levels.some(level => !efforts.includes(level)))) invalid();
		if (supportsEffort && !levels?.length) invalid();
		const primary = !overflow && row.value !== model;
		if (!picks.has(model) || primary) picks.set(model, { model, family, label, primary,
			levels: supportsEffort === false ? [] : efforts.filter(level => levels?.includes(level)) });
	}
	return [...picks.values()];
}

// Even metadata commands initialize hooks. Keep the real login: AGY uses
// /usr/bin/security to read the Keychain. Never retry an unguarded probe.
const probePolicy = `(version 1)
(allow default)
(deny file-read* (regex #"/hooks[.]json$") (with no-report) (with errno 2))
(deny process-exec*)
(allow process-exec* (literal (param "AGY")) (literal "/usr/bin/security"))`;

export async function agyProbe(args: string[], limits: { timeout: number; maxBuffer: number }) {
	const env = nativeEnv();
	const agy = Bun.which("agy", { PATH: env.PATH });
	if (!agy) throw new Error("Cannot find agy on the Mac");
	const binary = realpathSync(agy);
	const { stdout } = await run("/usr/bin/sandbox-exec", ["-D", `AGY=${binary}`, "-p", probePolicy, binary, ...args],
		{ ...limits, cwd: "/", env, killSignal: "SIGKILL" });
	return stdout;
}

export async function listGemini(): Promise<Pick[]> {
	try {
		return parseGemini(await agyProbe(["models"], { timeout, maxBuffer }));
	} catch {
		throw new Error("Cannot read agy models");
	}
}

export async function listClaude(): Promise<Pick[]> {
	const env = nativeEnv();
	const claude = Bun.which("claude", { PATH: env.PATH });
	if (!claude) throw new Error("Cannot find Claude Code on the Mac");
	try {
		const child = Bun.spawn([claude, "--safe-mode", "--no-session-persistence", "--strict-mcp-config", "--tools", "",
			"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
			{ cwd: "/", env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
		try {
			// Initialize only. Keep stdin open until the reply; never submit a user message.
			child.stdin.write('{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}\n');
			await child.stdin.flush();
			let bytes = 0;
			let pending = "";
			const decoder = new TextDecoder();
			for await (const chunk of child.stdout) {
				bytes += chunk.byteLength;
				if (bytes > maxBuffer) invalid();
				const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
				pending = lines.pop()!;
				for (const line of lines) {
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.type !== "control_response" || msg.response?.request_id !== "catalog") continue;
					if (msg.response.subtype !== "success") invalid();
					return parseClaude(msg.response.response?.models);
				}
			}
			return invalid();
		} finally {
			clearTimeout(timer);
			child.kill("SIGKILL");
			await child.exited;
		}
	} catch {
		throw new Error("Cannot read Claude Code models");
	}
}
