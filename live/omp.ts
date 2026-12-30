import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/store";
import { tmpdir } from "node:os";
import { strict as assert } from "node:assert";
import type { Message } from "@oh-my-pi/pi-ai";

export const root = realpathSync(join(import.meta.dir, ".."));
export const dir = mkdtempSync(join(tmpdir(), "omp-omniagent-"));
export const env = { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent"),
	OMP_OMNIGENT_STATE_DIR: join(dir, "bindings"), OMP_OMNIGENT_TRACE: join(dir, "trace.jsonl") };
export const flags = ["--offline", "--no-judge", "--no-title", "--no-prewalk", "--no-context-files", "--no-skills", "--no-rules",
	"--no-lsp", "--no-extensions", "-e", root, "--session-dir", join(dir, "sessions"), "--thinking", "low", "--max-time", "180"];

process.env.OMP_OMNIGENT_STATE_DIR = env.OMP_OMNIGENT_STATE_DIR;

export function fixture(files: Record<string, string>) {
	const cwd = join(realpathSync(dir), "project");
	const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
	for (const [name, content] of Object.entries(files)) {
		const path = join(cwd, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	git("init", "-b", "main", "-q");
	git("add", ".");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
	return { cwd, git };
}

// Claude's per-turn browser port closes when the VM stops. Compare durable
// native identities, never try to read a guest ID on Omnigent's Mac endpoint.
export function receipt(session: string, cwd = root) {
	const journal = new Store(cwd, session).load();
	assert.ok(journal?.last?.external && journal.last.observed && journal.work && !journal.pending, "Expected a completed native conversation");
	return { id: journal.binding.id, external: journal.last.external, model: journal.last.observed, job: journal.work.id };
}

export async function run(session: string, model: string, message: string, extra: string[] = [], cwd = root) {
	// Offline pins children to the parent's provider, defeating an explicit
	// omnigent/<model> task when the coordinator is a different provider.
	const args = model.startsWith("omnigent/") ? flags : flags.filter(flag => flag !== "--offline");
	const proc = Bun.spawn(["omp", ...args, "--session-id", session, "--model", model, "--mode", "json", "--wait-async",
		...extra, "-p", message], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [output, errors, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	const events = output.trim().split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
	const messages: Message[] = events.filter(e => e.type === "message_end").map(e => e.message);
	const last = messages.findLast(m => m.role === "assistant");
	if (code !== 0 || !last || last.role !== "assistant" || last.stopReason === "error") {
		throw new Error(`${model} exited ${code}: ${last?.role === "assistant" ? last.errorMessage ?? "incomplete" : "no assistant response"}\n${errors.slice(-1000)}`);
	}
	const text = last.content.map(block => block.type === "text" ? block.text : "").join("\n");
	return { text, events, messages, errors };
}

export function trace(mediumProfile?: "helium" | "haiku") {
	const records: { session: string; event: string; detail: string }[] = readFileSync(env.OMP_OMNIGENT_TRACE, "utf8").trim().split("\n").map(line => JSON.parse(line));
	for (const record of records) {
		if (record.event !== "route") continue;
		if (mediumProfile === "helium" && record.detail === "gemini-helium-medium") continue;
		if (mediumProfile === "haiku" && /^claude-haiku-[\d-]+ · medium$/.test(record.detail)) continue;
		assert.match(record.detail, /^(gemini-(helium|4-neon)-low|claude-(haiku|sonnet)-[\d-]+ · low)$/);
	}
	return records;
}
