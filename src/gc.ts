import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isProjectTrusted } from "@oh-my-pi/pi-utils/project-trust";
import { HttpError, snapshot } from "./api";
import { checkpointName, hasCheckpoint, stopContainer, workerVMs, type WorkerVM } from "./container";
import type { Job } from "./jobs";
import { identity, lockFile, LockBusy, processAlive, savePrivate, statePath, stateRoot, type Journal } from "./store";

const hour = 3_600_000;
const retention = 7 * 24 * hour;
const projectName = /^[a-f0-9]{64}$/;
const workID = /^[a-f0-9]{16}$/;
const run = promisify(execFile);

type Entry = { job?: Job; origin?: Job; updated: number };
type Binding = { file: string; record: Journal; updated: number };
type Observations = Record<string, number>;

function file<T>(path: string) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return;
	if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw new Error("Unsafe state record");
	return { record: JSON.parse(readFileSync(path, "utf8")) as T, updated: info.mtimeMs };
}

function entry(root: string, project: string, id: string): Entry {
	const dir = join(root, project, id);
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (!stat) return { updated: 0 };
	if (!stat.isDirectory() || realpathSync(dir) !== dir) throw new Error("Unsafe checkout directory");
	const job = file<Job>(join(dir, "job.json"));
	const origin = file<Job>(join(dir, "origin.json"));
	for (const data of [job, origin]) {
		if (!data) continue;
		const j = data.record;
		if (j.id !== id || j.dir !== dir || identity(j.repo.root) !== project || !Array.isArray(j.files) ||
			(j.harness !== "claude-native" && j.harness !== "antigravity-native")) throw new Error("Invalid job");
	}
	if (job && origin && (job.record.harness !== origin.record.harness || job.record.repo.base !== origin.record.repo.base ||
		job.record.repo.snapshot?.headSha !== origin.record.repo.snapshot?.headSha || job.record.owner !== origin.record.owner)) throw new Error("Job changed identity");
	return { job: job?.record, origin: origin?.record, updated: Math.max(stat.mtimeMs, job?.updated ?? 0, origin?.updated ?? 0) };
}

// An empty patch is insufficient: ignored files, stashes, staged-only work and
// edits made after capture all count. Never run Git with a worker's config.
async function pristine({ dir, harness, repo }: Job) {
	const allowed = ["origin.json", "job.json", "work", "attachments", "changes.patch"];
	if (repo.snapshot?.patchSha256) {
		const pack = lstatSync(join(dir, "baseline.pack"), { throwIfNoEntry: false });
		if (!pack?.isFile() || pack.nlink !== 1 || pack.uid !== process.getuid?.()) return false;
		allowed.push("baseline.pack");
	}
	if (harness === "claude-native" && hasCheckpoint(dir)) allowed.push(checkpointName);
	if (readdirSync(dir).some(n => !allowed.includes(n))) return false;
	const patch = lstatSync(join(dir, "changes.patch"), { throwIfNoEntry: false });
	if (patch && (!patch.isFile() || patch.size)) return false;
	const attachments = join(dir, "attachments");
	if (!lstatSync(attachments).isDirectory() || readdirSync(attachments).length) return false;
	const work = join(dir, "work");
	if (!lstatSync(work).isDirectory()) return false;
	const { stdout } = await run("/usr/bin/find", ["-P", work, "-cnewer", join(dir, "origin.json"), "-print", "-quit"], { timeout: 30_000 });
	return !stdout;
}

async function nativeIdle(binding: Binding) {
	const b = binding.record.binding;
	try {
		const s = await snapshot(b.id, AbortSignal.timeout(2500));
		return s.host_id === b.host && s.workspace === b.workspace && s.harness === b.route.harness &&
			(s.status === "idle" || s.archived) && !s.runner_online && !s.terminal_pending && !s.blocked_on &&
			!s.pending_inputs?.length && !s.pending_elicitations?.length && !s.background_task_count && !s.background_work_running;
	} catch (e) { return e instanceof HttpError && e.status === 404; }
}

export interface Collection {
	stopped: number; removed: number; retained: number; notes: string[];
}

interface Pass {
	root: string;
	dryRun: boolean;
	now: number;
	signal: AbortSignal;
	result: Collection;
	prior: Observations;
	next: Observations;
	sessions: Map<string, Binding[]>;
	unreadable: Set<string>;
	vms?: Map<string, WorkerVM>;
}

// Count from the first observation of a dead owner, not VM creation. Changing
// the VM, lease, or dispatch invalidates the observation. Never remove its disk here.
async function abandoned(pass: Pass, vm: WorkerVM, entry: Entry, ref?: Binding) {
	const key = identity(vm.work, vm.created, vm.started ?? "", String(entry.updated), String(ref?.updated ?? 0));
	const since = pass.prior[key];
	if (!Number.isFinite(since) || since > pass.now || pass.now - since < hour) {
		pass.next[key] = Number.isFinite(since) && since <= pass.now ? since : pass.now;
		return "abandoned VM · 1h grace";
	}
	if (!pass.dryRun) await stopContainer(vm.id, false, vm);
	pass.result.stopped++;
	pass.result.notes.push(`${pass.dryRun ? "Would stop" : "Stopped"} abandoned VM ${vm.id} · disk retained`);
}

async function reconcile(pass: Pass, project: string, id: string, item: Entry, entries: Map<string, Entry>) {
	const { job, origin } = item;
	const owner = job ?? origin;
	const vm = pass.vms?.get(id);
	const refs = pass.sessions.get(id) ?? [];
	const ref = refs[0];
	if (vm && (!vm.owned || vm.project !== project || owner && owner.harness !== "claude-native")) return "VM ownership mismatch";
	if (owner && processAlive(owner.pid) || !job && vm?.owner !== undefined && processAlive(vm.owner)) return "live owner";
	if (refs.length > 1 || owner && (pass.unreadable.has(basename(owner.owner)) || ref && (ref.file !== basename(owner.owner) ||
		ref.record.binding.route.harness !== owner.harness))) return "ambiguous binding";
	if (vm?.state === "running") return abandoned(pass, vm, item, ref);
	if (!owner || !origin) return "no pristine baseline";
	if (ref?.record.pending) return "unconfirmed dispatch";
	if (job && (job.files.length || !["idle", "merged"].includes(job.stage))) return job.stage;
	if (pass.now - Math.max(item.updated, ref?.updated ?? 0) < retention) return "under 7 days";
	if (owner.batch) {
		const batch = owner.batch;
		const peers = [...entries.values()].filter(e => e.job?.batch?.id === batch.id);
		if (peers.length !== batch.size || peers.some(e => e.job?.stage !== "idle")) return "unfinished batch";
	}
	if (owner.harness === "claude-native" && (!pass.vms || vm && vm.state !== "stopped")) return "VM not confirmed stopped";
	if (ref && owner.harness === "antigravity-native" && !await nativeIdle(ref)) return "native session busy or unreachable";
	if (!await pristine(owner)) return "checkout changed";
	pass.signal.throwIfAborted();
	if (!pass.dryRun) {
		if (vm) await stopContainer(id, true, vm);
		await rm(owner.dir, { recursive: true });
	}
	pass.result.removed++;
	pass.result.notes.push(`${pass.dryRun ? "Would remove" : "Removed"} pristine checkout ${id}${vm ? " and stopped VM" : ""} · ${owner.repo.root}`);
}

async function visit(pass: Pass, project: string, ids: Set<string>) {
	const folder = join(pass.root, project);
	const entries = new Map<string, Entry>();
	const keep = (id: string, reason: string) => {
		pass.result.retained++;
		pass.result.notes.push(`Keep ${id} · ${reason} · ${folder}`);
	};
	for (const id of ids) {
		try { entries.set(id, entry(pass.root, project, id)); }
		catch { keep(id, "invalid or unsafe job record"); }
	}
	for (const [id, item] of entries) {
		pass.signal.throwIfAborted();
		try {
			const reason = await reconcile(pass, project, id, item, entries);
			if (reason) keep(id, reason);
		} catch {
			pass.signal.throwIfAborted();
			keep(id, "could not verify or reclaim safely");
		}
	}
}

async function inspect(pass: Pass) {
	const { root, signal, result } = pass;
	const projects = new Map<string, Set<string>>();
	for (const name of existsSync(root) ? readdirSync(root) : []) {
		if (projectName.test(name)) projects.set(name, new Set());
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
		try {
			const binding = file<Journal>(join(root, name));
			const id = binding?.record.work?.id;
			if (!binding || !id) continue;
			const refs = pass.sessions.get(id) ?? [];
			refs.push({ file: name, ...binding });
			pass.sessions.set(id, refs);
		} catch { pass.unreadable.add(name); }
	}
	if (pass.unreadable.size) result.notes.push(`Unreadable session records: ${pass.unreadable.size}; retaining associated work.`);
	try { pass.vms ??= await workerVMs(root); }
	catch { result.notes.push("Apple Container unavailable; Claude work retained."); }
	for (const vm of pass.vms?.values() ?? []) {
		const ids = projects.get(vm.project) ?? new Set<string>();
		ids.add(vm.id);
		projects.set(vm.project, ids);
	}
	for (const [project, ids] of projects) {
		signal.throwIfAborted();
		const folder = join(root, project);
		try {
			const directory = lstatSync(folder, { throwIfNoEntry: false });
			if (directory && !directory.isDirectory()) throw new Error("Invalid project");
			if (directory) for (const n of readdirSync(folder)) if (workID.test(n)) ids.add(n);
			if (!ids.size) continue;
			if (pass.dryRun || !directory) await visit(pass, project, ids);
			else await lockFile(join(folder, "integration.lock"), 0, () => visit(pass, project, ids));
		} catch (e) {
			signal.throwIfAborted();
			result.notes.push(`Skip ${folder} · ${e instanceof LockBusy ? "busy" : "unsafe or unreadable"}`);
		}
	}
}

export async function collect({ dryRun = false, now = Date.now(), signal = AbortSignal.timeout(120_000) } = {}): Promise<Collection> {
	const result: Collection = { stopped: 0, removed: 0, retained: 0, notes: [] };
	const path = resolve(statePath());
	let root: string;
	let vms: Map<string, WorkerVM> | undefined;
	if (!existsSync(path)) {
		// A lost state directory must not make a surviving VM invisible. Don't
		// create state on a dry run or for a profile with no matching workers.
		root = existsSync(dirname(path)) ? join(realpathSync(dirname(path)), basename(path)) : path;
		try { vms = await workerVMs(root); }
		catch { result.notes.push("Apple Container unavailable."); return result; }
		if (!vms.size) return result;
		if (!dryRun) root = realpathSync(stateRoot());
	} else root = realpathSync(stateRoot());
	const sweep = async () => {
		const ledger = join(root, "gc.json");
		const prior = file<Observations>(ledger)?.record ?? {};
		const next: Observations = {};
		await inspect({ root, signal, dryRun, now, result, prior, next, sessions: new Map(), unreadable: new Set(), vms });
		signal.throwIfAborted();
		if (!dryRun && JSON.stringify(prior) !== JSON.stringify(next)) savePrivate(ledger, next);
		return result;
	};
	return dryRun ? sweep() : lockFile(join(root, "gc.lock"), 0, sweep);
}

export function gcSummary(result: Collection, dryRun = false) {
	return `Omnigent GC · ${dryRun ? "dry run" : "completed"} · all projects · ${result.stopped} VM stops · ${result.removed} removals · ${result.retained} retained`;
}

// Only one timer per main session, never a timer per task. A slow pass cannot
// overlap its successor, and background cleanup does not keep OMP alive.
export function scheduleGC(report: (result?: Collection) => void, interval = 15 * 60_000) {
	const stop = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	async function tick() {
		if (isProjectTrusted()) {
			try {
				const result = await collect({ signal: AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]) });
				if (!stop.signal.aborted) report(result);
			} catch (error) {
				if (!stop.signal.aborted && !(error instanceof LockBusy)) report();
			}
		}
		if (!stop.signal.aborted) timer = setTimeout(tick, interval).unref();
	}
	void tick();
	return () => {
		stop.abort();
		clearTimeout(timer);
	};
}
