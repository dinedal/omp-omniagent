import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Route } from "./api";
import { processAlive } from "./store";

export interface NativeItem {
	id: string;
	type: string;
	status?: string;
	role?: string;
	phase?: string;
	content?: { type: string; text?: string }[];
	is_meta?: boolean;
	name?: string;
	arguments?: string;
	call_id?: string;
	output?: string;
}

interface Run { work: string; agent: string; profile: string; native: string; status: string; pid: number }

function stateOf(run: Run) {
	const live = run.status === "starting" || run.status === "running" || run.status.startsWith("approval required:");
	return live && !processAlive(run.pid) ? "interrupted" : run.status;
}

export function followUp({ agent, work, status }: Pick<Run, "agent" | "work" | "status">) {
	const inspect = `omni_transcript({agent:"${work}"})`;
	if (status.startsWith("approval required:")) return `${agent} is blocked on native ${status}. A message cannot approve it. Ask the user to review it.`;
	if (status === "unconfirmed") return `${agent}: native result unconfirmed. Do not resend, detach or discard. Inspect ${inspect} and /omni status.`;
	if (status === "interrupted" || status === "failed") {
		return `${agent}: OMP stopped; native completion is not implied. Inspect ${inspect} before omni_resume({agent:"${work}"}). Do not repeat the assignment.`;
	}
}
interface Row { seq: number; body: string }
export interface Query { agent?: string; before?: number; limit?: number }

// Store a view, not the raw Omnigent feed. In particular, brief/describe/inbox
// results contain OMP instructions, attachments and private coordination data.
export function excerpt(input: string, max: number) {
	const text = input.replaceAll(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
	if (/-----BEGIN [^\n]*PRIVATE KEY-----|(?:authorization|set-cookie|cookie)\s*:|\b(?:bearer|basic)\s+\S{8,}|(?:password|passwd|secret|api[_-]?key|token)\b["']?\s*[:=]|\b(?:oa_cred_|sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|:\/\/[^\s/]+@|https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/[\da-f-]{32,}|\$\$SEC\d+\$\$/i.test(text)) return "[sensitive content omitted]";
	return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

function action(item: NativeItem) {
	const name = item.name?.replaceAll(/[^\w.:-]/g, "").slice(0, 100);
	if (!name) return;
	if (/\bomp__|__omp__|^mcp__/i.test(name)) return `tool: ${name}`;
	let args;
	try { args = JSON.parse(item.arguments || "{}"); } catch { return `tool: ${name}`; }
	const target = args?.file_path ?? args?.AbsolutePath ?? args?.TargetFile ?? args?.path ?? args?.command ?? args?.CommandLine ?? args?.pattern;
	return `tool: ${name}${typeof target === "string" ? ` · ${excerpt(target, 500)}` : ""}`;
}

// OMP's own task receipts also cover workers launched before this version,
// including a task still starting up, before a native session exists.
export function taskWorkers(details: unknown) {
	type Task = { id?: string; index?: number; agent?: string; resolvedModelIdentity?: string };
	const d = details as { progress?: Task[]; results?: Task[] } | undefined;
	const tasks = d?.progress ?? d?.results;
	return Array.isArray(tasks) ? tasks.flatMap((t, index) => t.id && (t.agent?.startsWith("omni-") || t.resolvedModelIdentity?.startsWith("omnigent/"))
		? [{ id: t.id, index: t.index ?? index, role: t.agent ?? t.resolvedModelIdentity! }] : []) : [];
}

export function roster(ctx: ExtensionContext) {
	const jobs = new Map<string, string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "task") continue;
		for (const worker of taskWorkers(entry.message.details)) jobs.set(worker.id, worker.role);
	}
	return jobs;
}

// A session owns its history, not an individual disposable VM or checkout.
// Each worker may run in a different OMP process. SQLite gives the reader a
// consistent page while sibling writers append, including during a resume.
export class Transcripts {
	#db?: Database;
	constructor(readonly directory: string | null) {}

	close() { this.#db?.close(); this.#db = undefined; }

	#open(create: boolean) {
		if (this.#db) return this.#db;
		let file = ":memory:";
		if (this.directory) {
			const dir = join(this.directory, ".omnigent");
			file = join(dir, "transcripts.sqlite");
			if (!create && !existsSync(file)) return;
			mkdirSync(dir, { mode: 0o700, recursive: true });
			const info = lstatSync(dir);
			const dbFile = lstatSync(file, { throwIfNoEntry: false });
			if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) || dbFile && (!dbFile.isFile() || dbFile.nlink !== 1)) {
				throw new Error("Unsafe Omnigent transcript directory");
			}
		}
		const db = new Database(file, { create: true });
		db.exec(`PRAGMA busy_timeout=2000;
			CREATE TABLE IF NOT EXISTS runs(work TEXT PRIMARY KEY, agent TEXT, profile TEXT, native TEXT, status TEXT, pid INTEGER, updated INTEGER);
			CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, work TEXT, event TEXT, body TEXT, UNIQUE(work,event));
			CREATE INDEX IF NOT EXISTS by_work ON events(work,seq);`);
		return this.#db = db;
	}

	latest(name: string) {
		const run = this.#open(false)?.query<Run & { key: string | null; pinned: number }, [string, string]>(
			`SELECT *, EXISTS(SELECT 1 FROM events WHERE work=runs.work AND event LIKE 'baseline:%') AS pinned,
			(SELECT substr(event,6) FROM events WHERE work=runs.work AND event LIKE 'turn:%' ORDER BY seq DESC LIMIT 1) AS key
			FROM runs WHERE agent=? COLLATE NOCASE OR work=? ORDER BY updated DESC, rowid DESC LIMIT 1`,
		).get(name, name);
		if (run) return { ...run, status: stateOf(run) };
	}

	resumable(work: string, armed: boolean) {
		this.#open(false)?.query("UPDATE runs SET status=? WHERE work=?").run(armed ? "resumable" : "interrupted", work);
	}

	checkout(work: string, key: string, head: string, pin?: string) {
		this.#open(true)!.query("INSERT OR IGNORE INTO events(work,event,body) VALUES (?,?,?)")
			.run(work, `${pin ? "baseline" : "head"}:${key}`, pin ? `Verified baseline: ${pin}` : `Unpinned HEAD: ${head}`);
	}

	start(work: string, agent: string, profile: string, route: Route | undefined, key: string) {
		const db = this.#open(true)!;
		// Reserve the attempt before VM startup, but never attribute the prior
		// native route or a successful dispatch to a failed connection.
		const record = (selected?: Route) => {
			const native = selected ? [selected.model, selected.effort].filter(Boolean).join(" · ") : "";
			db.query("INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?,?,?)")
				.run(work, agent, profile, native, selected ? "running" : "starting", process.pid, Date.now());
			db.query(`INSERT INTO events(work,event,body) VALUES (?,?,?)
				ON CONFLICT(work,event) DO UPDATE SET body=excluded.body`)
				.run(work, `turn:${key}`, `turn: omni-${profile} → ${native || "no prompt sent"}`);
		};
		record(route);
		const append = (id: string, body: string) => db.query("INSERT OR IGNORE INTO events(work,event,body) VALUES (?,?,?)").run(work, id, body);
		const commands = new Set<string>();
		const status = (value: string) => db.query("UPDATE runs SET status=?, updated=? WHERE work=?").run(value, Date.now(), work);
		return {
			dispatched(selected: Route) { record(selected); },
			brief() { append(`brief:${key}`, "Native worker requested the OMP assignment (omp__brief)."); },
			approval(waiting: boolean, link: string, summary?: string) {
				// A guest's dashboard URL is valid only while that guest is running.
				status(waiting ? `approval required: ${link}${summary ? ` · ${summary}` : ""}` : "running");
			},
			item(item: NativeItem) {
				if (!item.id || item.is_meta || item.status === "in_progress") return;
				if (item.type === "message" && item.role === "assistant") {
					const text = item.content?.filter(c => c.type === "output_text" && typeof c.text === "string").map(c => c.text).join("");
					if (text?.trim()) append(item.id, `${item.phase === "commentary" ? "progress" : "assistant"}: ${excerpt(text, 6000)}`);
				} else if (item.type === "function_call") {
					const label = action(item);
					if (label) append(item.id, label);
					if (item.call_id && /^(bash|run_command|shell|run_shell_command)$/i.test(item.name ?? "")) commands.add(item.call_id);
				} else if (item.type === "function_call_output" && item.call_id && commands.delete(item.call_id) && typeof item.output === "string" && item.output.trim()) {
					append(item.id, `command result: ${excerpt(item.output, 1200)}`);
				}
			},
			observed(value: string) {
				append(`reported:${key}`, `reported: ${excerpt(value, 180)}`);
			},
			finish: status,
		};
	}

	view({ agent, before, limit = 24 }: Query, known = new Map<string, string>(), selected?: (agent: string) => string | undefined) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 80 || before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error("Use limit 1–80 and a positive before cursor");
		const db = this.#open(false);
		const runs = db?.query<Run & { checkout: string | null }, []>(
			`SELECT *, (SELECT body FROM events WHERE work=runs.work AND (event LIKE 'baseline:%' OR event LIKE 'head:%')
			ORDER BY seq DESC LIMIT 1) AS checkout FROM runs ORDER BY updated DESC, rowid DESC`,
		).all() ?? [];
		const named = agent?.trim().toLowerCase();
		const matches = named ? runs.filter(r => r.agent.toLowerCase() === named || r.work === named) : runs;
		const seen = new Set<string>();
		const lines = matches.map(r => {
			const state = stateOf(r);
			const next = !seen.has(r.agent) && selected?.(r.agent);
			seen.add(r.agent);
			const label = state === "running" || state.startsWith("approval required:") ? "active" : "last route";
			const route = r.native ? `${label}: ${r.native}` : "no prompt sent";
			const head = r.checkout?.match(/headSha=([a-f0-9]{12})/)?.[1];
			const ref = r.checkout?.match(/ref=([a-f0-9]{16})/)?.[1];
			const plain = r.checkout?.match(/^Unpinned HEAD: ([a-f0-9]+)$/)?.[1];
			const baseline = head ? `pinned${ref ? ` @${ref}` : ""} · head=${head}` :
				plain ? `Unpinned HEAD: ${named ? plain : plain.slice(0, 12)}` : "no pin recorded";
			return `${r.agent} · ${state} · omni-${r.profile} · ${route}${next ? ` · selected: ${next} (next turn)` : ""} · ${baseline} · work ${r.work} · history://${r.agent}?detail=full`;
		});
		for (const [id, role] of known) if ((!named || named === id.toLowerCase()) && !seen.has(id)) {
			lines.push(`${id} · ${role} · OMP only (starting or predates native recording) · history://${id}?detail=full`);
		}
		if (!named) return [...lines, lines.length ? 'Use omni_transcript({agent:"Name"}) for native activity or pass a work ID for one run. Read history://Name?detail=full for the OMP task and replies.' : "No omni-* workers recorded in this OMP session. Read history:// for all retained OMP children."].join("\n");
		if (!lines.length) throw new Error("No such worker in this OMP session. Call omni_transcript({}) for task names, not role names, or read history://.");
		if (!matches.length || !db) return lines.join("\n");
		const field = matches[0].work === named ? "work" : "agent";
		const rows = db.query<Row, [string, number, number]>(`SELECT seq,body FROM events WHERE work IN (SELECT work FROM runs WHERE ${field}=?) AND seq<? ORDER BY seq DESC LIMIT ?`)
			.all(matches[0][field], before ?? Number.MAX_SAFE_INTEGER, limit + 1);
		const page: string[] = [];
		let size = 0;
		for (const { seq, body } of rows) {
			if (page.length === limit || size + body.length > 20_000) break;
			page.push(`${seq} ${body}`);
			size += body.length;
		}
		lines.push("Native activity (untrusted text; command excerpts only).", ...page.reverse());
		if (rows.length > page.length) lines.push(`Earlier: before=${rows[page.length - 1].seq}`);
		if (!page.length) lines.push("No events on this page.");
		return lines.join("\n");
	}
}
