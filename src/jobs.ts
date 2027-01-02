import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { Harness } from "./api";
import { applyToTarget, capture, createCheckout, dependencyInputs, freezeTarget, integrate, repository, TargetConflict,
	type PreparedSnapshot, type Repo } from "./checkout";
import { selectedTarget, selectTarget, targetHead, type IntegrationTarget, type TargetRequest } from "./target";
import { hasCheckpoint, stopContainer, type RuntimeImage } from "./container";
import { projectImage } from "./images";
import { lockFile, processAlive, project, read, savePrivate, stateRoot, Store, type Journal } from "./store";
import { CheckFailed, projectChecks, verifier } from "./verify";

type Policy = "verified" | "manual" | "never";
interface Settings { policy: Policy; verify?: string; scope?: string }
export interface Batch { id: string; size: number }
export interface Job {
	id: string;
	dir: string;
	repo: Repo;
	harness: Harness;
	image?: RuntimeImage;
	owner: string;
	agent?: string;
	batch?: Batch;
	pid: number;
	policy: Policy;
	stage: "running" | "idle" | "ready" | "checks-failed" | "blocked" | "interrupted" | "resumable" | "refreshing" | "merged" | "applying" | "integrated";
	target?: IntegrationTarget;
	attempt?: string;
	conflict?: boolean;
	resolves?: string[];
	resolvedBy?: string;
	archived?: boolean;
	resume?: { session: string; external: string; key: string };
	files: string[];
	reason?: string;
	tip?: string;
}

const valid = /^[0-9a-f]{16}$/;

function settings(root: string) {
	return read<Settings>(join(project(root), "settings.json")) ?? { policy: "verified" };
}

// Hold only while reserving a job or integrating; workers execute concurrently.
function locked<T>(root: string, action: () => Promise<T>) {
	return lockFile(join(project(root), "integration.lock"), 360, action);
}

function save(job: Job) { savePrivate(join(job.dir, "job.json"), job); }
function load(root: string, id: string) {
	if (!valid.test(id)) throw new Error("Use the full work ID from /omni status");
	const dir = join(project(root), id);
	const job = read<Job>(join(dir, "job.json"));
	if (!job) return;
	if (job.dir !== dir || job.id !== id || realpathSync(dir) !== dir || job.repo.root !== root) throw new Error("Invalid Omnigent work record");
	return job;
}

function list(root: string) {
	return readdirSync(project(root)).filter(id => valid.test(id)).flatMap(id => load(root, id) ?? []);
}

function alive(job: Job) {
	return job.stage === "running" && processAlive(job.pid);
}

function approved(repo: Repo, requested?: string) {
	if (!requested) return repo.scope;
	const dir = realpathSync(resolve(repo.root, requested));
	const below = relative(join(repo.root, repo.scope), dir);
	if (below === ".." || below.startsWith("../") || !statSync(dir).isDirectory()) throw new Error("Approved path must be inside the OMP workspace");
	return relative(repo.root, dir) || ".";
}

// A target authorizes only uncommitted edits in a separate candidate. It
// never grants a new scope, or permission to fast-forward the source branch.
function targetPolicy(repo: Repo) {
	const config = settings(repo.root);
	if (config.policy === "never") throw new Error("Omni policy never prohibits integration targets");
	return approved(repo, config.scope);
}

export async function integrationTarget(cwd: string, session: string, request: TargetRequest) {
	const repo = await repository(cwd);
	return locked(repo.root, async () => {
		const prior = selectedTarget(cwd, session);
		if (request.action === "create" || request.action === "set") targetPolicy(repo);
		if (request.action === "clear" && prior && list(repo.root).some(j => j.target?.id === prior.id && alive(j))) {
			throw new Error("Wait for running integration workers before clearing the target");
		}
		const active = await selectTarget(repo, cwd, session, request);
		const target = active ?? prior;
		const workers = target && list(repo.root).filter(j => j.target?.id === target.id).map(job => ({
			agent: job.agent, work: job.id, state: job.resolvedBy ? "resolved" : job.stage === "running" && !alive(job) ? "interrupted" : job.stage,
			files: job.files.length, reason: job.resolvedBy ? undefined : job.reason, resolvedBy: job.resolvedBy,
		}));
		return { active: !!active, path: target?.path, baseSha: target?.baseSha, workers };
	});
}

function conflicts(repo: Repo, target: IntegrationTarget, ids: string[]) {
	return ids.map(id => {
		const job = load(repo.root, id);
		if (!job?.conflict || job.stage !== "blocked" || job.resolvedBy || job.target?.id !== target.id || job.repo.scope !== repo.scope) {
			throw new Error(`No unresolved conflict ${id} for this integration target and scope`);
		}
		return job;
	});
}

export async function targetSnapshot(cwd: string, session: string, resolves: string[] = []) {
	const target = selectedTarget(cwd, session);
	if (!target) {
		if (resolves.length) throw new Error("Omni-Resolve needs an active integration target");
		return;
	}
	const repo = await repository(cwd);
	return locked(repo.root, async () => {
		repo.scope = targetPolicy(repo);
		const base = await targetHead(repo, target);
		const evidence = new Map(conflicts(repo, target, resolves).map(j => [j.id, j.dir]));
		const prepared = await freezeTarget(repo, target, base, evidence);
		if (await targetHead(repo, target) !== base) throw new Error("Integration target moved during snapshot");
		return prepared;
	});
}

type Target = { agent: string; work: string };

function retained(repo: Repo, cwd: string, target: Target, refresh = false) {
	const job = load(repo.root, target.work);
	const allowed = refresh ? ["idle", "ready", "blocked", "checks-failed", "integrated"] : ["running", "interrupted", "resumable"];
	if (!job || (job.agent ?? "Main") !== target.agent || alive(job) || !allowed.includes(job.stage)) {
		throw new Error(`No ${refresh ? "completed" : "interrupted"} worker with this identity`);
	}
	const file = basename(job.owner);
	if (!/^[\da-f]{64}\.json$/.test(file) || job.owner !== join(stateRoot(), file) || realpathSync(job.owner) !== join(realpathSync(stateRoot()), file)) {
		throw new Error("Invalid worker journal owner");
	}
	const journal = Store.read(job.owner, cwd);
	const path = join(job.dir, "work", job.repo.scope);
	if (!journal || journal.work?.id !== job.id || journal.binding.route.harness !== job.harness ||
		realpathSync(path) !== path || journal.binding.workspace !== (job.harness === "claude-native" ? join("/workspace", job.repo.scope) : path)) {
		throw new Error("The retained checkout or its native binding changed");
	}
	return { job, journal };
}

export async function retainedWorker(cwd: string, target: Target) {
	return retained(await repository(cwd), cwd, target);
}

// Only a recorded worker of this parent may be rearmed. The next turn consumes
// this permit under the same lock and checks the native identity again.
export async function allowFollowUp(cwd: string, target: Target, key: string,
	inspect: (job: Job, journal: Journal) => Promise<string>, armed: () => void) {
	const repo = await repository(cwd);
	return locked(repo.root, async () => {
		const { job, journal } = retained(repo, cwd, target);
		if (journal.pending) throw new Error("Dispatch unconfirmed. Reconcile the original request; do not resend it.");
		if (job.repo.branch !== repo.branch || job.repo.scope !== approved(repo, settings(repo.root).scope)) {
			throw new Error("The current branch or approved scope differs from the interrupted worker");
		}
		const external = await inspect(job, journal);
		if (!external) throw new Error("Cannot confirm the native conversation");
		job.stage = "resumable";
		job.resume = { session: journal.binding.id, external, key };
		save(job);
		armed();
	});
}

function pin(repo: Repo, snapshot: PreparedSnapshot) {
	if (snapshot.root !== repo.root) throw new Error("Snapshot belongs to another OMP repository. No worker launched.");
	repo.snapshot = snapshot.info;
	repo.base = snapshot.info.baseSha;
}

export async function beginJob(cwd: string, owner: string, harness: Harness, options: {
	previous?: string; pending?: boolean; agent?: string; batch?: Batch; readOnly?: boolean; binding?: string;
	snapshot?: PreparedSnapshot; pinned?: boolean;
} = {}) {
	const repo = await repository(cwd);
	const { job, fresh, feedback, resume } = await locked(repo.root, async () => {
		const config = settings(repo.root);
		repo.scope = approved(repo, config.scope);
		const all = list(repo.root);
		if (all.some(j => j.owner === owner && alive(j))) throw new Error("This Omnigent worker is already active");
		const prior = all.find(j => j.id === options.previous && j.owner === owner);
		const target = options.snapshot?.target ?? prior?.target;
		if (target) {
			if (realpathSync(cwd) !== target.cwd) throw new Error("Integration target belongs to a different OMP workspace");
			targetPolicy(repo);
			await targetHead(repo, target);
			if (prior && !["idle", "interrupted", "resumable", "running"].includes(prior.stage)) {
				throw new Error("Integration worker needs a refreshed checkout before another turn");
			}
		}
		if (prior?.stage === "refreshing") throw new Error("Incomplete snapshot refresh. Inspect the retained checkout before continuing.");
		if (options.pinned && !prior?.repo.snapshot) throw new Error("Pinned checkout unavailable. Launch a fresh task with its snapshot ref.");
		if (options.snapshot) {
			if (prior) throw new Error("Use omni_refresh to replace an existing worker baseline");
			pin(repo, options.snapshot);
		} else if (prior?.repo.snapshot) {
			repo.snapshot = prior.repo.snapshot;
			repo.base = prior.repo.base;
		}
		if (prior && ["running", "interrupted"].includes(prior.stage) && !options.pending) {
			throw new Error(`Interrupted worker ${prior.id}. No prompt sent. Inspect /omni transcript ${prior.id} before /omni resume ${prior.id}.`);
		}
		// Never move an in-flight turn or retained edits to a new image. An idle
		// session can start fresh after a sandbox upgrade or project rebuild.
		const retainedImage = prior?.harness === harness && (options.pending || !["idle", "merged"].includes(prior.stage));
		const image = harness !== "claude-native" ? undefined : retainedImage ? prior!.image : await projectImage(repo);
		const reusable = prior && prior.stage !== "merged" && prior.harness === harness && prior.repo.scope === repo.scope &&
			prior.repo.branch === repo.branch && (prior.repo.base === repo.base || prior.stage !== "idle") && !options.readOnly &&
			prior.image?.name === image?.name;
		if (options.pending && !reusable) throw new Error("Cannot recover the private checkout for an unconfirmed dispatch. Do not repeat it.");
		if (prior?.repo.snapshot && !reusable) throw new Error("Pinned worker identity, scope, branch or image changed. Launch a fresh task with a snapshot ref.");
		if (prior?.stage === "resumable" && (!reusable || !prior.resume || prior.resume.session !== options.binding ||
			prior.agent !== options.agent || options.pending)) throw new Error("Cannot resume a different worker, scope, branch or harness");
		if (prior && !reusable && prior.stage !== "merged" && prior.stage !== "idle") {
			throw new Error(`Work ${prior.id} is still isolated. Merge, discard or /omni detach first.`);
		}
		const id = reusable ? prior.id : randomUUID().replaceAll("-", "").slice(0, 16);
		const dir = join(project(repo.root), id);
		if (!reusable) {
			mkdirSync(dir, { mode: 0o700 });
			mkdirSync(join(dir, "attachments"), { mode: 0o700 });
		}
		const retained = reusable && prior.stage !== "idle" ? prior : undefined;
		const policy = retained && retained.policy !== "verified" ? retained.policy : config.policy;
		const job: Job = { id, dir, repo: reusable ? prior.repo : repo, owner, harness, image,
			target, attempt: target ? randomUUID() : undefined, resolves: options.snapshot?.resolves ?? prior?.resolves,
			policy: options.readOnly ? "never" : repo.snapshot && policy === "verified" ? "manual" : policy,
			agent: options.agent, batch: retained?.batch ?? options.batch, archived: prior?.archived, stage: "running", pid: process.pid, files: [] };
		save(job);
		return { job, fresh: !reusable, feedback: retained?.stage === "checks-failed" ? retained.reason : undefined, resume: retained?.resume };
	});
	try {
		if (fresh) {
			await createCheckout(job.repo, job.dir, options.snapshot);
			// Never rewrite on resume. GC compares inode change times (including
			// ignored files and .git) to this pre-dispatch marker outside the VM.
			savePrivate(join(job.dir, "origin.json"), job);
		}
		const path = join(job.dir, "work", job.repo.scope);
		if (realpathSync(path) !== path || !statSync(path).isDirectory()) throw new Error("Missing or unsafe approved path in the pinned checkout");
		return { job, fresh, path, feedback, resume };
	} catch (error) {
		if (fresh) rmSync(job.dir, { recursive: true, force: true });
		else interruptJob(job, error);
		throw error;
	}
}

// Replace the checkout only after the new tree and original stopped session
// have both been verified. Keep the old checkout (including ignored files)
// and export outside the worker mount until explicit discard or integration.
export async function refreshJob(cwd: string, target: Target, prepared: PreparedSnapshot,
	confirm: (job: Job, journal: Journal) => Promise<void>) {
	const repo = await repository(cwd);
	pin(repo, prepared);
	return locked(repo.root, async () => {
		const { job, journal } = retained(repo, cwd, target, true);
		if (job.target?.id !== prepared.target?.id) throw new Error("Cannot change a worker's integration target. Start a fresh named worker.");
		if (job.target) {
			targetPolicy(repo);
			await targetHead(repo, job.target);
			if (job.stage === "blocked" && !job.resolvedBy) throw new Error(`Work ${job.id} is not integrated. ${job.reason}`);
		}
		repo.scope = approved(repo, settings(repo.root).scope);
		if (job.repo.branch !== repo.branch || job.repo.scope !== repo.scope ||
			journal.pending || !journal.last?.external) throw new Error("Refresh requires a completed worker on the same branch and scope, with confirmed dispatch");
		if (!job.repo.snapshot && (!job.agent || job.stage !== "idle" || job.files.length || job.batch)) {
			throw new Error("Only an idle unpinned worker with no pending changes or batch can be pinned. Review the existing work first.");
		}
		if (job.harness === "claude-native" && (await projectImage(repo)).name !== job.image?.name) {
			throw new Error("Snapshot requires a different Claude image. Launch a fresh resolver with the new ref.");
		}
		const stage = mkdtempSync(join(job.dir, ".refresh-"));
		const archive = join(job.dir, `previous-${randomUUID()}`);
		const next: Job = { ...job, repo, policy: job.policy === "verified" ? "manual" : job.policy,
			stage: "idle", files: [], archived: true, reason: undefined, batch: undefined,
			conflict: undefined, resolvedBy: undefined, resolves: undefined };
		try {
			await createCheckout(repo, stage, prepared);
			await confirm(job, journal);
			mkdirSync(archive, { mode: 0o700 });
			savePrivate(join(archive, "job.json"), job);
			save({ ...job, stage: "refreshing" });
			const moved: [string, string][] = [];
			const move = (from: string, to: string, file: string) => {
				const path = join(from, file);
				if (!existsSync(path)) return;
				renameSync(path, join(to, file));
				moved.push([join(to, file), path]);
			};
			try {
				for (const file of ["work", "baseline.pack", "origin.json", "changes.patch"]) move(job.dir, archive, file);
				for (const file of ["work", "baseline.pack"]) move(stage, job.dir, file);
				savePrivate(join(job.dir, "origin.json"), next);
				// The journal must forbid fallback to HEAD even if cleanup later
				// removes this checkout. A crash before save(next) stays refreshing.
				if (!journal.work!.pinned) savePrivate(job.owner, { ...journal, work: { ...journal.work, pinned: true } });
				save(next);
			} catch (error) {
				for (const [from, to] of moved.reverse()) renameSync(from, to);
				if (!journal.work!.pinned) savePrivate(job.owner, journal);
				save(job);
				throw error;
			}
			return { work: job.id, archive, baseline: baselineLabel(repo) };
		} finally { rmSync(stage, { recursive: true, force: true }); }
	});
}

function reason(error: unknown) {
	return (error instanceof Error ? error.message : "Worker interrupted").replaceAll(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 1100);
}

export function interruptJob(job: Job, error: unknown) {
	if (job.stage !== "running") return;
	job.stage = "interrupted";
	job.reason = reason(error);
	save(job);
}

async function remove(job: Job) {
	if (job.harness === "claude-native") await stopContainer(job.id, true);
	rmSync(job.dir, { recursive: true, force: true });
}

// Save the end of the barrier before merged members disappear. Otherwise the
// remaining idle members look like an unfinished batch to every future GC.
function releaseBatch(peers: Job[]) {
	const batch = peers[0]?.batch;
	if (!batch || peers.length !== batch.size || peers.some(p => p.stage !== "idle" && p.stage !== "merged")) return;
	for (const peer of peers) if (peer.stage === "idle") {
		delete peer.batch;
		save(peer);
	}
}

async function publish(jobs: Job[], config: Settings, signal: AbortSignal) {
	const [{ repo }] = jobs;
	let tip: string;
	try {
		const claude = jobs.filter(j => j.harness === "claude-native");
		const image = claude[0]?.image;
		if (claude.some(j => j.image?.name !== image?.name)) throw new Error("Workers used different project images. Verify and merge separately.");
		if (!config.verify && jobs.some(j => j.files.includes("package.json"))) {
			throw new Error("Package scripts changed. Set an independent /omni verify <command> before merging.");
		}
		tip = await integrate(jobs, async (root, checkSignal) => {
			// Dependency changes must be checked in a clean environment, not
			// against the previous lockfile's installed packages.
			const use = image?.inputs && (await dependencyInputs(root, "HEAD")).key !== image.inputs ? undefined : image;
			const command = config.verify || await projectChecks(repo.root, repo.base, use?.automatic);
			if (!command) throw new Error("No verification command. Set /omni verify <command>, then use /omni merge <id>.");
			await verifier(command, claude.length > 0, use)(root, checkSignal);
		}, signal);
	} catch (error) {
		for (const job of jobs) {
			job.stage = error instanceof CheckFailed ? "checks-failed" : "blocked";
			job.reason = reason(error);
			save(job);
		}
		throw error;
	}
	const lines = [`Merged ${jobs.map(j => j.id).join(", ")} into ${repo.branch} at ${tip.slice(0, 12)} after verification.`];
	for (const job of jobs) {
		job.stage = "merged";
		job.tip = tip;
		delete job.reason;
		save(job);
	}
	const batches = new Set(jobs.flatMap(j => j.batch ? [j.batch.id] : []));
	if (batches.size) {
		const all = list(repo.root);
		for (const id of batches) releaseBatch(all.filter(p => p.batch?.id === id));
	}
	for (const job of jobs) {
		try { await remove(job); }
		catch { lines.push(`Cleanup retained ${job.id}; use /omni cleanup.`); }
	}
	return lines.join("\n");
}

async function finishTarget(job: Job, target: IntegrationTarget, signal: AbortSignal, onIdle?: () => Promise<void>) {
	const current = load(job.repo.root, job.id);
	if (current?.stage !== "running" || current.attempt !== job.attempt) throw new Error("This worker return was already handled");
	job.files = await capture(job.repo, job.dir);
	signal.throwIfAborted();
	if (!job.files.length) {
		job.stage = "idle";
		save(job);
		await onIdle?.();
		return `Work ${job.id} · Integration target unchanged. No worker changes.${job.resolves?.length ? " Conflict still open." : ""}`;
	}
	// After a crash, an applying record must be inspected, never replayed.
	job.stage = "applying";
	save(job);
	let applied: string[];
	let resolved: Job[];
	try {
		const repo = await repository(target.cwd);
		if (targetPolicy(repo) !== job.repo.scope || job.policy === "never") throw new Error("Approved scope or integration policy changed");
		resolved = conflicts(job.repo, target, job.resolves ?? []);
		const validate = () => targetHead(repo, target);
		const head = await validate();
		if (head !== job.repo.base) throw new TargetConflict("Conflict: integration target HEAD moved since dispatch");
		applied = await applyToTarget(job, target, head, validate, signal);
	} catch (error) {
		job.stage = "blocked";
		job.conflict = error instanceof TargetConflict;
		job.reason = reason(error);
		save(job);
		const next = job.conflict ? `Start a fresh resolver with a separate line "Omni-Resolve: ${job.id}" in its task.` :
			"Inspect the candidate and retained patch. Do not reapply blindly.";
		return `Work ${job.id} · Integration target blocked. ${job.reason} ${next}`;
	}
	job.stage = "integrated";
	save(job);
	for (const prior of resolved) {
		prior.resolvedBy = job.id;
		save(prior);
	}
	await onIdle?.();
	return `Work ${job.id} · ${applied.length ? `Applied to integration target · ${applied.length} files` : "Already present in integration target"}. Uncommitted; review there.`;
}

// Must be called only after the native owner has stopped. The worker can never
// submit a path list, a command or a branch to this gate.
export async function finishJob(job: Job, signal: AbortSignal, readOnly = false, onIdle?: () => Promise<void>) {
	signal.throwIfAborted();
	const target = job.target;
	if (target && !readOnly) return locked(job.repo.root, () => finishTarget(job, target, signal, onIdle));
	job.files = await capture(job.repo, job.dir);
	return locked(job.repo.root, async () => {
		signal.throwIfAborted();
		if (readOnly) {
			if (job.files.length) throw new Error("Read-only Omnigent worker changed its private checkout; nothing merged");
			await remove(job);
			return;
		}
		job.stage = job.files.length ? "ready" : "idle";
		save(job);
		if (job.stage === "idle") await onIdle?.();
		if (job.repo.snapshot) {
			const result = job.files.length ? `Worker-only patch retained. See omni_transcript({agent:"${job.id}"}) for workerPatch.` : "No worker changes.";
			return `Work ${job.id} · treeSha=${job.repo.snapshot.treeSha}. ${result} No automatic merge.`;
		}
		const config = settings(job.repo.root);
		const batch = job.batch;
		const peers = batch ? list(job.repo.root).filter(j => j.batch?.id === batch.id) : [job];
		// A correction by one member must retest the whole failed candidate.
		// Never treat a conflict, incomplete turn or cancellation as a test failure.
		const ready = peers.filter(p => p.stage === "ready" || p.stage === "checks-failed");
		if (!ready.length) {
			if (batch) releaseBatch(peers);
			return;
		}
		if (batch && (peers.length !== batch.size || peers.some(j => !["ready", "idle", "checks-failed"].includes(j.stage)))) {
			return `Work ${job.id} isolated; waiting for the other workers. No partial merge.`;
		}
		if (config.policy !== "verified" || peers.some(j => j.policy !== "verified" || approved(j.repo, config.scope) !== j.repo.scope)) {
			return `Work ${ready.map(j => j.id).join(", ")} retained. Inspect with /omni diff <id>.`;
		}
		return publish(ready, config, signal);
	});
}

export function baselineLabel(repo: Repo) {
	const seed = repo.snapshot;
	return seed ? `baseSha=${seed.baseSha} · treeSha=${seed.treeSha} · headSha=${seed.headSha}${seed.patchSha256 ? ` · patchSha256=${seed.patchSha256}` : ""}${seed.ref ? ` · ref=${seed.ref}` : ""}` :
		`${repo.branch}@${repo.base.slice(0, 10)}`;
}

export async function snapshotReport(cwd: string, target: Target) {
	const job = load((await repository(cwd)).root, target.work);
	if (!job?.repo.snapshot || (job.agent ?? "Main") !== target.agent) return;
	const delta = job.stage === "integrated" ? "Applied to integration target. Do not apply this patch again." :
		job.resolvedBy ? `Resolved by ${job.resolvedBy}. Do not reapply.` :
		["ready", "checks-failed", "blocked"].includes(job.stage) && job.files.length ?
		`workerPatch=${join(job.dir, "changes.patch")} · ${job.files.length} files (worker changes only, coordinator path)` :
		job.stage === "idle" ? "No worker changes." : "No completed worker patch for this turn.";
	const destination = job.target ? `\nIntegration target · ${job.target.path} · ${job.stage}${job.reason ? ` · ${job.reason}` : ""}` : "";
	return `Pinned baseline · ${baselineLabel(job.repo)}${destination}\n${delta}`;
}

function describe(job: Job) {
	const stage = job.stage === "running" && !alive(job) ? "interrupted" : job.stage;
	const platform = job.harness !== "claude-native" ? "agy · macOS" : hasCheckpoint(job.dir) ?
		"Claude · checkpoint saved" : `Apple Container · omp-claude-${job.id} · ${job.image?.name ?? "previous image"}`;
	return `${job.id}${job.agent ? ` (${job.agent})` : ""} · ${platform} · ${stage} · ${baselineLabel(job.repo)} · ${job.repo.scope} · ${job.files.length} files${job.reason ? `\n${job.reason}` : ""}\n${join(job.dir, "work")}`;
}

export async function control(cwd: string, input: string, signal: AbortSignal) {
	const repo = await repository(cwd);
	const [action, ...rest] = input.trim().split(/\s+/);
	const value = input.trim().slice(action.length).trim();
	const root = repo.root;
	if (action === "status") {
		const config = settings(root);
		return [`Worktrees · ${config.policy} · ${config.scope ?? repo.scope} · ${config.verify ? "custom checks" : "project checks"}`,
			...list(root).map(describe)].join("\n");
	}
	return locked(root, async () => {
		const config = settings(root);
		if (action === "policy" || action === "scope" || action === "verify") {
			if (!value) throw new Error(`Specify a value for /omni ${action}`);
			if (action === "policy") {
				if (value !== "verified" && value !== "manual" && value !== "never") throw new Error("Policy: verified, manual or never");
				config.policy = value;
			} else if (action === "scope") {
				config.scope = value === "." ? undefined : approved(repo, resolve(cwd, value));
			} else config.verify = value === "auto" ? undefined : value;
			savePrivate(join(project(root), "settings.json"), config);
			return `Saved ${action} for ${root}.`;
		}
		if (action === "cleanup") {
			const all = list(root);
			const done = all.filter(j => j.stage === "merged" || j.stage === "idle" && !j.archived &&
				(!j.batch || !all.some(peer => peer.batch?.id === j.batch!.id && peer.stage !== "idle" && peer.stage !== "merged")));
			for (const job of done) await remove(job);
			return `Removed ${done.length} completed worktrees. Pending changes and interrupted jobs retained.`;
		}
		if (!rest.length || (action !== "merge" && rest.length !== 1) || new Set(rest).size !== rest.length) throw new Error(`Specify work ID${action === "merge" ? "s" : ""} from /omni status`);
		const jobs = rest.map(id => {
			const job = load(root, id);
			if (!job || alive(job)) throw new Error(`Unknown or running work: ${id}`);
			return job;
		});
		const job = jobs[0];
		if (action === "discard") {
			await remove(job);
			return `Discarded ${job.id}.`;
		}
		if (action === "diff") {
			if (["interrupted", "running", "resumable"].includes(job.stage)) throw new Error(`Uncaptured work: inspect ${join(job.dir, "work")} before continuing.`);
			if (!job.files.length) return "No pending changes.";
			const path = join(job.dir, "changes.patch");
			const patch = await Bun.file(path).slice(0, 24_000).text();
			return `${path}\n${patch.replaceAll(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ")}${statSync(path).size > 24_000 ? "\n… full patch at path above" : ""}`;
		}
		if (action !== "merge" || config.policy === "never") throw new Error("Merging is disabled. Use /omni policy manual to enable explicit integration.");
		if (jobs.some(j => j.target)) throw new Error("Integration target workers never merge into the source checkout");
		if (jobs.some(j => !["ready", "checks-failed", "blocked"].includes(j.stage))) throw new Error("Only captured, completed work is eligible for integration");
		for (const item of jobs) if (approved(repo, config.scope) !== item.repo.scope) throw new Error("The approved path has changed");
		return publish(jobs, config, signal);
	});
}
