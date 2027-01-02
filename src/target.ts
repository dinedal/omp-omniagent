import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkConfig, git, type Repo } from "./checkout";
import { identity, read, savePrivate, stateRoot } from "./store";

export interface IntegrationTarget {
	id: string;
	owner: string;
	cwd: string;
	root: string;
	branch: string;
	path: string;
	gitDir: string;
	stamp: string;
	baseSha: string;
}
export interface TargetRequest { action: "create" | "set" | "clear" | "status"; baseSha?: string; path?: string }

const location = (owner: string) => join(stateRoot(), `${owner}.target.json`);
const lease = (target: IntegrationTarget) => join(target.gitDir, "omp-omniagent-target");
const key = (cwd: string, session: string) => identity(realpathSync(cwd), session);

export function selectedTarget(cwd: string, session: string) {
	const owner = key(cwd, session);
	const target = read<IntegrationTarget>(location(owner));
	if (target && (target.owner !== owner || !target.id || !target.gitDir)) throw new Error("Invalid Omni target binding");
	return target;
}

function stamp(path: string) {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || realpathSync(path) !== path) throw new Error("Unsafe integration directory");
	return `${stat.dev}:${stat.ino}`;
}

// Do not run Git in a caller-supplied directory until both pointers match a
// linked worktree of this repository. The primary checkout is never eligible.
async function inspect(repo: Repo, path: string) {
	if (!relative(repo.root, path).startsWith("../") || !relative(path, repo.root).startsWith("../")) {
		throw new Error("Use a separate integration worktree outside the OMP checkout");
	}
	const common = realpathSync(resolve(repo.root, await git(repo.root, "rev-parse", "--git-common-dir")));
	const link = join(path, ".git");
	if (!lstatSync(link).isFile()) throw new Error("Expected a linked integration worktree");
	const pointer = /^gitdir: (.+)\n?$/.exec(readFileSync(link, "utf8"));
	const gitDir = pointer && realpathSync(resolve(path, pointer[1]));
	if (!gitDir || dirname(gitDir) !== join(common, "worktrees") ||
		realpathSync(resolve(gitDir, readFileSync(join(gitDir, "gitdir"), "utf8").trimEnd())) !== link ||
		realpathSync(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trimEnd())) !== common) {
		throw new Error("Integration worktree does not belong to the OMP repository");
	}
	const stampId = `${stamp(path)}:${stamp(gitDir)}`;
	const head = readFileSync(join(gitDir, "HEAD"), "utf8").trimEnd();
	if (head.length !== repo.base.length || !/^[0-9a-f]+$/.test(head)) throw new Error("Use a detached integration worktree, not a branch");
	if (readdirSync(gitDir).some(name => /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|sequencer|rebase-apply|rebase-merge|index\.lock)$/.test(name)) ||
		await git(path, "ls-files", "-u")) throw new Error("Finish the Git operation in the integration worktree first");
	return { gitDir, stamp: stampId, head };
}

export async function targetHead(repo: Repo, target: IntegrationTarget) {
	if (repo.root !== target.root || repo.branch !== target.branch || read<IntegrationTarget>(location(target.owner))?.id !== target.id) {
		throw new Error("Integration target or source branch changed. Never redirect a worker to another checkout.");
	}
	const current = await inspect(repo, target.path);
	if (target.gitDir !== current.gitDir || target.stamp !== current.stamp || readFileSync(lease(target), "utf8") !== target.id) {
		throw new Error("Integration target was replaced");
	}
	return current.head;
}

// Caller holds the source project lock. Clearing a selection only releases the
// lease. Uncommitted candidate files and detached delivery commits are not ours to delete.
export async function selectTarget(repo: Repo, cwd: string, session: string, request: TargetRequest) {
	const { action, baseSha, path: supplied } = request;
	if (action !== "create" && baseSha !== undefined || (action === "set") !== (supplied !== undefined)) {
		throw new Error("Use create [--baseSha SHA], set --path PATH, status or clear");
	}
	const prior = selectedTarget(cwd, session);
	if (action === "clear") {
		if (prior) {
			const file = lease(prior);
			if (lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file && readFileSync(file, "utf8") === prior.id) unlinkSync(file);
			unlinkSync(location(prior.owner));
		}
		return;
	}
	if (action === "status") return prior;
	if (prior) {
		if (supplied !== undefined && realpathSync(supplied) !== prior.path || baseSha !== undefined && baseSha !== prior.baseSha) {
			throw new Error("This session already targets a different candidate. Finish and clear it before switching.");
		}
		await targetHead(repo, prior);
		return prior;
	}
	if (supplied !== undefined && (!isAbsolute(supplied) || /[\x00-\x1f]/.test(supplied))) throw new Error("Supply an absolute worktree path");
	const base = baseSha ?? repo.base;
	if (base.length !== repo.base.length || !/^[0-9a-f]+$/.test(base) || await git(repo.root, "cat-file", "-t", base) !== "commit") {
		throw new Error("Use the full SHA of a local commit as baseSha");
	}
	await checkConfig(repo);
	const path = supplied ? realpathSync(supplied) : mkdtempSync(join(realpathSync(tmpdir()), "omp-farm."));
	if (!supplied) {
		try { await git(repo.root, "worktree", "add", "--detach", "--quiet", "--", path, base); }
		catch (error) {
			if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && !readdirSync(path).length) rmdirSync(path);
			throw error;
		}
	}
	const { head, gitDir, stamp } = await inspect(repo, path);
	if (!supplied && head !== base) throw new Error(`Integration checkout at ${path} differs from requested commit`);
	if (supplied && await git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all")) {
		throw new Error("Attach a clean, dedicated worktree; add intended inputs after selection");
	}
	const target: IntegrationTarget = { id: randomUUID(), owner: key(cwd, session), cwd: realpathSync(cwd), root: repo.root, branch: repo.branch,
		path, gitDir, stamp, baseSha: head };
	try { writeFileSync(lease(target), target.id, { flag: "wx", mode: 0o600 }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Integration worktree already selected by another OMP session");
		throw error;
	}
	try { savePrivate(location(target.owner), target); }
	catch (error) { unlinkSync(lease(target)); throw error; }
	return target;
}
