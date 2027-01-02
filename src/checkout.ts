import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { identity } from "./store";
import type { IntegrationTarget } from "./target";

export interface Baseline {
	ref?: string;
	baseSha: string;
	headSha: string;
	treeSha: string;
	patchSha256?: string;
	inputs: string;
}
export interface PreparedSnapshot {
	root: string;
	info: Baseline;
	pack?: Uint8Array;
	manifests: string[];
	target?: IntegrationTarget;
	resolves?: string[];
}
export type Repo = { root: string; branch: string; base: string; scope: string; snapshot?: Baseline };
type Change = { repo: Repo; dir: string; id: string };

// In particular, don't inherit a caller's GIT_DIR, index, config, helpers or attributes.
const env = {
	PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0",
	GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
};
const options = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
	"-c", "core.untrackedCache=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0"];
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function run(cwd: string, args: string[], input?: string | Uint8Array | number, noMatch = false) {
	const proc = Bun.spawn(["/usr/bin/git", ...options, ...args], {
		cwd, env, stdin: typeof input === "string" ? Buffer.from(input) : input ?? "ignore", stdout: "pipe", stderr: "pipe",
	});
	const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).bytes(), new Response(proc.stderr).text()]);
	if (code && !(noMatch && code === 1)) {
		throw new Error(`Git ${args[0]} failed: ${err.replaceAll(/[\x00-\x1f]/g, " ").trim().slice(0, 400)}`);
	}
	return out;
}

export async function git(cwd: string, ...args: string[]) {
	return utf8.decode(await run(cwd, args)).replace(/\n$/, "");
}

function records(bytes: Uint8Array) {
	return utf8.decode(bytes).split("\0").slice(0, -1);
}

export async function repository(cwd: string): Promise<Repo> {
	const here = await realpath(cwd);
	const root = await realpath(await git(here, "rev-parse", "--show-toplevel"));
	const scope = relative(root, here) || ".";
	if (scope === ".." || scope.startsWith("../")) throw new Error("Expected a Git project directory");
	const ref = utf8.decode(await run(root, ["symbolic-ref", "-q", "HEAD"], undefined, true)).trimEnd();
	if (!ref.startsWith("refs/heads/")) throw new Error("Integration needs a named Git branch, not detached HEAD");
	const base = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
	return { root, branch: ref.slice(11), base, scope };
}

// Only root manifests from a pinned commit enter dependency preparation. Don't
// traverse the live checkout, follow symlinks, or pass project configuration.
export async function dependencyInputs(root: string, base: string) {
	const names = ["pyproject.toml", "uv.lock", ".python-version", "requirements.txt", "package.json", "bun.lock", "bun.lockb", "package-lock.json"];
	const rows = records(await run(root, ["ls-tree", "-z", base, "--", ...names]));
	const files = rows.map(row => {
		const [metadata, name] = row.split("\t");
		const [mode, type, oid] = metadata.split(" ");
		if (!names.includes(name) || type !== "blob" || !/^100(644|755)$/.test(mode)) throw new Error("Dependency inputs must be regular files");
		return { name, oid };
	});
	return {
		key: identity(...rows), names: files.map(f => f.name),
		async copyTo(dir: string) {
			for (const { name, oid } of files) {
				await writeFile(join(dir, name), await run(root, ["cat-file", "blob", oid]), { flag: "wx", mode: 0o600 });
			}
		},
	};
}

async function fetchCommits(root: string, source: string, commits: string[], shallow = false) {
	await git(root, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
		...(shallow ? ["--depth=1"] : []), "--", source, ...commits);
}

// Fetch by object ID, not a local clone: no remotes, hard links, alternates or uncommitted files.
async function init(root: string, source: string, base: string, ...other: string[]) {
	await git(root, "init", "-q", "--template=", "-b", "omnigent", `--object-format=${base.length === 64 ? "sha256" : "sha1"}`);
	await git(root, "config", "user.name", "Omnigent");
	await git(root, "config", "user.email", "worker@omnigent.invalid");
	// Work with the exact blobs even in projects that normally transform files on checkout.
	await mkdir(join(root, ".git/info"), { recursive: true });
	await writeFile(join(root, ".git/info/attributes"), "* !filter !text !eol !crlf !ident !working-tree-encoding !diff !merge\n");
	// Only the pinned trees belong in the disposable repositories. In particular,
	// don't give every worker a copy of files deleted long ago.
	await fetchCommits(root, source, [base, ...other], true);
}

const patchArgs = ["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv"];
const packName = "baseline.pack";

async function patchFile(root: string, name: string) {
	try {
		// Resolve the per-worktree gitdir, not .git (a file in linked checkouts).
		// Reserve one namespace: this must not be a general Git metadata reader.
		if (name.startsWith("git-dir:")) {
			name = name.slice("git-dir:".length);
			if (!name.startsWith("omp-omniagent/") || !name.endsWith(".patch")) throw new Error();
			root = await realpath(await git(root, "rev-parse", "--absolute-git-dir"));
		}
		checkPath(name, ".");
		const path = join(root, name);
		if (await realpath(path) !== path) throw new Error();
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error();
			return await file.readFile();
		} finally { await file.close(); }
	} catch {
		throw new Error("snapshotPatch must be a nonempty regular file relative to the OMP Git root or git-dir:omp-omniagent/<id>/candidate.patch, without links, traversal or .git");
	}
}

export async function prepareSnapshot(cwd: string, request: {
	baseSha?: string; snapshotPatch?: string; patchSha256?: string; treeSha?: string;
}): Promise<PreparedSnapshot> {
	const repo = await repository(cwd);
	if (request.baseSha === undefined && request.snapshotPatch === undefined) throw new Error("Supply baseSha or snapshotPatch");
	if (request.patchSha256 !== undefined && request.snapshotPatch === undefined) throw new Error("patchSha256 needs snapshotPatch");
	const baseSha = request.baseSha?.toLowerCase() ?? repo.base;
	if (baseSha.length !== repo.base.length || !/^[0-9a-f]+$/.test(baseSha) ||
		await git(repo.root, "cat-file", "-t", baseSha).catch(() => "") !== "commit") {
		throw new Error("baseSha must be the full SHA of an available commit in this OMP repository. No worker launched.");
	}
	return temporary(async root => {
		await init(root, repo.root, baseSha);
		let patchSha256: string | undefined;
		if (request.snapshotPatch !== undefined) {
			const patch = await patchFile(repo.root, request.snapshotPatch);
			patchSha256 = new Bun.CryptoHasher("sha256").update(patch).digest("hex");
			if (request.patchSha256 !== undefined && patchSha256 !== request.patchSha256.toLowerCase()) {
				throw new Error("snapshotPatch does not match patchSha256. No worker launched.");
			}
			await git(root, "read-tree", baseSha);
			try { await run(root, ["apply", "--cached", "--whitespace=nowarn", "-"], patch); }
			catch { throw new Error("snapshotPatch does not apply cleanly to baseSha. No worker launched."); }
			await review(root, baseSha, ".");
			// git apply can relocate text hunks or ignore stale index lines. Require
			// a byte-exact round trip, including both full blob IDs and binary data.
			if (Buffer.compare(patch, await run(root, [...patchArgs, baseSha, "--"]))) {
				throw new Error("snapshotPatch mismatch. Generate git diff --binary --full-index --no-renames <baseSha> with all additions staged.");
			}
		}
		const prepared = await freeze(root, repo.root, baseSha, patchSha256);
		if (request.treeSha !== undefined && prepared.info.treeSha !== request.treeSha.toLowerCase()) {
			throw new Error("Snapshot treeSha mismatch. Include all new files and dependencies. No worker launched.");
		}
		return prepared;
	});
}

// Only the disposable repository gets the synthetic commit and supplemental objects.
async function freeze(root: string, source: string, baseSha: string, patchSha256?: string): Promise<PreparedSnapshot> {
	let headSha = baseSha, pack: Uint8Array | undefined;
	const treeSha = patchSha256 ? await git(root, "write-tree") : await git(root, "rev-parse", `${baseSha}^{tree}`);
	if (patchSha256) {
		headSha = await git(root, "commit-tree", treeSha, "-p", baseSha, "-m", "Omni private baseline");
		pack = await run(root, ["pack-objects", "--stdout", "--revs"], `${headSha}\n^${baseSha}\n`);
	}
	const inputs = await dependencyInputs(root, headSha);
	return { root: source, info: { baseSha, headSha, treeSha, patchSha256, inputs: inputs.key }, pack, manifests: inputs.names };
}

// Use the same manifest allowlist as a normal image build. The installer
// gets just the selected blobs, not the source tree, patch or Mac environment.
export function snapshotInputs(snapshot: PreparedSnapshot) {
	const { info, pack } = snapshot;
	return {
		key: info.inputs, names: snapshot.manifests,
		copyTo: (dir: string) => temporary(async root => {
			await init(root, snapshot.root, info.baseSha);
			if (pack) await run(root, ["index-pack", "--stdin", "--strict"], pack);
			const inputs = await dependencyInputs(root, info.headSha);
			if (inputs.key !== info.inputs) throw new Error("Snapshot dependencies changed");
			await inputs.copyTo(dir);
		}),
	};
}

async function loadBaseline(root: string, repo: Repo, dir: string) {
	await init(root, repo.root, repo.base);
	const seed = repo.snapshot;
	if (!seed) return repo.base;
	if (seed.patchSha256) {
		const file = await open(join(dir, packName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (!(await file.stat()).isFile()) throw new Error("Unsafe baseline pack");
			await run(root, ["index-pack", "--stdin", "--strict"], file.fd);
		} finally { await file.close(); }
	}
	if (seed.baseSha !== repo.base || await git(root, "rev-parse", "--verify", `${seed.headSha}^{tree}`) !== seed.treeSha) {
		throw new Error("Private snapshot baseline changed");
	}
	return seed.headSha;
}

export async function createCheckout(repo: Repo, dir: string, prepared?: PreparedSnapshot): Promise<void> {
	const work = join(dir, "work");
	await mkdir(work, { mode: 0o700 });
	if (prepared?.pack) await writeFile(join(dir, packName), prepared.pack, { mode: 0o600, flag: "wx" });
	const head = await loadBaseline(work, repo, dir);
	await git(work, "checkout", "-q", "-b", "omnigent", head);
	if (repo.snapshot) {
		await git(work, "diff-index", "--quiet", "--no-ext-diff", head, "--");
		if (await git(work, "write-tree") !== repo.snapshot.treeSha) throw new Error("Private checkout did not match the snapshot tree");
	}
	// A dirty host may have replaced a committed symlink with the caller's directory.
	if (repo.scope !== ".") {
		checkPath(repo.scope, ".");
		let path = work;
		for (const part of repo.scope.split("/")) {
			path = join(path, part);
			if (!(await lstat(path)).isDirectory()) throw new Error("Worker scope is not a real directory in the pinned commit");
		}
	}
}

async function temporary<T>(action: (root: string) => Promise<T>) {
	const root = await mkdtemp(join(await realpath(tmpdir()), "omnigent-git-"));
	try {
		return await action(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function normalizedName(part: string) {
	// HFS can ignore format characters and case when resolving metadata paths.
	return part.normalize("NFKC").replaceAll(/\p{Cf}/gu, "").toLowerCase();
}

function checkPath(name: string, scope: string) {
	for (const part of name.split(/[\\/]/)) {
		const normalized = normalizedName(part);
		if (!part || part === "." || part === ".." || /^(?:\.git|git~1)(?:[ .]*$|:)/i.test(normalized)) {
			throw new Error(`Unsafe Git path: ${JSON.stringify(name)}`);
		}
	}
	if (scope !== "." && !name.startsWith(`${scope}/`)) throw new Error(`Outside worker scope: ${JSON.stringify(name)}`);
}

const allowedMode = /^(000000|100644|100755)$/;
async function review(root: string, base: string, scope: string) {
	const raw = records(await run(root, ["diff", "--cached", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base, "--"]));
	const names: string[] = [];
	for (let i = 0; i < raw.length; i += 2) {
		const [before, after] = raw[i].slice(1).split(" ");
		if (!allowedMode.test(before) || !allowedMode.test(after)) throw new Error("Cannot integrate symlinks or gitlinks");
		checkPath(raw[i + 1], scope);
		names.push(raw[i + 1]);
	}
	return names;
}

// Walk only real directories. The only worker policy read by Git is .gitignore;
// check-ignore has an explicit trusted Git directory, never work/.git.
async function snapshot(root: string, work: string, base: string) {
	if (!(await lstat(work)).isDirectory()) throw new Error("Unsafe worker checkout directory");
	const tracked = new Map<string, { mode: string; oid: string }>();
	const parents = new Set<string>();
	for (const entry of records(await run(root, ["ls-tree", "-rz", base]))) {
		const tab = entry.indexOf("\t");
		const [mode, , oid] = entry.slice(0, tab).split(" ");
		const name = entry.slice(tab + 1);
		tracked.set(name, { mode, oid });
		for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) parents.add(name.slice(0, i));
	}
	const files: { name: string; mode: string; old?: { mode: string; oid: string } }[] = [];
	let dirs = [""];
	while (dirs.length) {
		const paths: string[] = [];
		const unknown: string[] = [];
		for (const dir of dirs) {
			for (const entry of await readdir(join(work, dir), { withFileTypes: true })) {
				if (entry.name.includes("\uFFFD")) throw new Error("Invalid UTF-8 worker path");
				const name = dir + entry.name;
				if (name === ".git") continue;
				checkPath(name, ".");
				if (normalizedName(entry.name) === ".gitignore" && !entry.isSymbolicLink()) {
					const stat = await lstat(join(work, name));
					if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe worker .gitignore");
				}
				paths.push(name);
				// check-ignore disallows literal pathspec mode. Prefix ./ so a leading : is data.
				if (!tracked.has(name) && !parents.has(name)) unknown.push(`./${name}${entry.isDirectory() ? "/" : ""}`);
			}
		}
		const ignored = new Set(unknown.length ? records(await run(root,
			[`--git-dir=${root}/.git`, `--work-tree=${work}`, "check-ignore", "--no-index", "-z", "--stdin"],
			unknown.join("\0") + "\0", true)).map(path => path.replace(/^\.\//, "")) : []);
		dirs = [];
		for (const name of paths) {
			if (ignored.has(name) || ignored.has(`${name}/`)) continue;
			const path = join(work, name);
			const stat = await lstat(path);
			const old = tracked.get(name);
			if (old?.mode === "160000") {
				if (!stat.isDirectory() || (await readdir(path)).length) throw new Error("Cannot change gitlinks");
			} else if (stat.isDirectory()) {
				dirs.push(`${name}/`);
				continue;
			} else if (stat.isSymbolicLink()) {
				if (old?.mode !== "120000" || Buffer.compare(await run(root, ["cat-file", "blob", old.oid]), await readlink(path, "buffer"))) {
					throw new Error(`Unsafe symlink: ${JSON.stringify(name)}`);
				}
			} else if (stat.isFile() && stat.nlink === 1) {
				files.push({ name, mode: stat.mode & constants.S_IXUSR ? "100755" : "100644", old });
			} else {
				throw new Error(`Unsafe worker file: ${JSON.stringify(name)}`);
			}
			tracked.delete(name);
		}
	}
	// --stdin-paths uses Git's C quoting, not shell quoting. No path is a pathspec.
	const index = Array.from(tracked.keys(), name => `0 ${"0".repeat(base.length)}\t${name}\0`);
	if (files.length) {
		const input = files.map(({ name }) => `"${join(work, name).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"\n`).join("");
		const ids = utf8.decode(await run(root, ["hash-object", "-w", "--no-filters", "--stdin-paths"], input)).trimEnd().split("\n");
		if (ids.length !== files.length) throw new Error("Incomplete worker snapshot");
		files.forEach(({ name, mode, old }, i) => {
			if (old?.mode !== mode || old.oid !== ids[i]) index.push(`${mode} ${ids[i]}\t${name}\0`);
		});
	}
	if (index.length) await run(root, ["update-index", "-z", "--index-info"], index.join(""));
}

export async function capture(repo: Repo, dir: string): Promise<string[]> {
	return temporary(async root => {
		const head = await loadBaseline(root, repo, dir);
		await git(root, "read-tree", head);
		await snapshot(root, resolve(dir, "work"), head);
		const paths = await review(root, head, repo.scope);
		const patch = await run(root, [...patchArgs, head, "--"]);
		await writeFile(join(dir, "changes.patch"), patch, { mode: 0o600 });
		return paths;
	});
}

export const evidenceDir = ".omni-conflicts";

// Read the linked worktree with a private index. Neither the user's index nor
// the coordinator's staging area is an input to (or changed by) delegation.
export async function freezeTarget(repo: Repo, target: IntegrationTarget, base: string, evidence: Map<string, string>) {
	return temporary(async root => {
		await init(root, repo.root, base);
		await git(root, "read-tree", base);
		await snapshot(root, target.path, base);
		await review(root, base, ".");
		if (evidence.size) {
			if (await git(root, "ls-files", "--", evidenceDir) || await lstat(join(target.path, evidenceDir)).then(() => true, e => {
				if (e.code !== "ENOENT") throw e;
				return false;
			})) throw new Error(`The resolver needs ${evidenceDir}/ reserved for conflict evidence`);
			for (const [id, dir] of evidence) {
				const oid = await git(root, "hash-object", "-w", "--no-filters", "--", join(dir, "changes.patch"));
				await git(root, "update-index", "--add", "--cacheinfo", `100644,${oid},${evidenceDir}/${id}.patch`);
			}
		}
		const patch = await run(root, [...patchArgs, base, "--"]);
		const prepared = await freeze(root, repo.root, base, patch.length ? new Bun.CryptoHasher("sha256").update(patch).digest("hex") : undefined);
		prepared.target = target;
		if (evidence.size) prepared.resolves = [...evidence.keys()];
		prepared.info.ref = identity(target.id, base, prepared.info.treeSha).slice(0, 16);
		return prepared;
	});
}

export class TargetConflict extends Error {}

// Three-way merge only in a disposable index: never leave conflict markers,
// stages or a partially accepted multi-file patch in the integration checkout.
export async function applyToTarget(change: Change, target: IntegrationTarget, head: string,
	revalidate: () => Promise<string>, signal: AbortSignal) {
	const { repo, dir } = change;
	return temporary(async root => {
		await loadBaseline(root, repo, dir);
		await git(root, "read-tree", head);
		await snapshot(root, target.path, head);
		const before = await git(root, "write-tree");
		try {
			await git(root, "apply", "--cached", "--3way", "--whitespace=nowarn", "--", join(dir, "changes.patch"));
		} catch (error) {
			throw new TargetConflict(`Conflict: ${error}`);
		}
		const paths = await review(root, before, repo.scope);
		for (const name of paths) {
			const normalized = normalizedName(name);
			if (/(^|\/)\.gitattributes$/.test(normalized) || normalized.split("/")[0] === evidenceDir) {
				throw new Error(`Cannot integrate worker changes to ${name}`);
			}
		}
		if (!paths.length) return paths;
		const patch = await run(root, [...patchArgs, before, "--"]);
		await git(root, "read-tree", before);
		if (await revalidate() !== head) throw new Error("Integration target moved during integration");
		signal.throwIfAborted();
		// read-tree populated blob IDs, not stat data. Verify the files
		// against those IDs before apply --index checks for concurrent edits.
		const destination = [`--git-dir=${root}/.git`, `--work-tree=${target.path}`];
		await git(target.path, ...destination, "update-index", "--refresh");
		signal.throwIfAborted();
		await run(target.path, [...destination, "apply", "--index", "--whitespace=nowarn", "-"], patch);
		return paths;
	});
}

export async function checkConfig(repo: Repo) {
	const config = records(await run(repo.root, ["config", "--null", "--list", "--name-only"]));
	if (config.some(key => /^filter\..+\.(clean|smudge|process|required)$/.test(key) || key === `branch.${repo.branch}.mergeoptions`)) {
		throw new Error("Cannot safely integrate with local Git filters or custom merge options");
	}
}

async function clean(repo: Repo, expected?: string) {
	const { root } = repo;
	const state = await readdir(await git(root, "rev-parse", "--absolute-git-dir"));
	if (state.some(name => /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|sequencer|rebase-apply|rebase-merge|index\.lock)$/.test(name))) {
		throw new Error("Cannot integrate during another Git operation");
	}
	await checkConfig(repo);
	const index = records(await run(root, ["ls-files", "-v", "-z"]));
	if (index.some(path => !path.startsWith("H ")) || await git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")) {
		throw new Error("Integration needs a clean working tree and index (including untracked files)");
	}
	const current = await repository(root);
	if (current.root !== root || current.branch !== repo.branch || (expected && current.base !== expected)) {
		throw new Error("Integration target branch moved");
	}
	return current.base;
}

export async function integrate(changes: Change[], verify: (projectRoot: string, signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<string> {
	if (!changes.length) throw new Error("No worker changes to integrate");
	const { repo } = changes[0];
	const { root, branch } = repo;
	if (changes.some(c => c.repo.root !== root || c.repo.branch !== branch)) throw new Error("Different worker integration targets");
	signal.throwIfAborted();
	const start = await clean(repo);
	if (changes.some(c => c.repo.snapshot)) {
		const tree = await git(root, "rev-parse", `${start}^{tree}`);
		if (changes.some(c => c.repo.snapshot && c.repo.snapshot.treeSha !== tree)) {
			throw new Error("Integration target differs from the pinned tree. Apply the worker-only patch to the matching candidate instead.");
		}
	}
	return temporary(async candidate => {
		const bases = new Set(changes.map(c => c.repo.base));
		bases.delete(start);
		await init(candidate, root, start, ...bases);
		await git(candidate, "read-tree", start);
		let tip = start;
		for (const change of changes) {
			signal.throwIfAborted();
			try {
				await git(candidate, "apply", "--cached", "--3way", "--whitespace=nowarn", "--", resolve(change.dir, "changes.patch"));
			} catch (error) {
				throw new Error(`Conflict or invalid worker patch for ${change.id}: ${error}`);
			}
			const paths = await review(candidate, tip, change.repo.scope);
			if (!paths.length) throw new Error(`No remaining changes for ${change.id}`);
			// Fast-forward checkout would interpret the worker's own conversion rules on the host.
			if (paths.some(path => /(^|\/)\.gitattributes$/.test(normalizedName(path)))) throw new Error("Cannot publish worker .gitattributes changes");
			const tree = await git(candidate, "write-tree");
			tip = await git(candidate, "commit-tree", tree, "-p", tip, "-m", `Omnigent: ${change.id}`);
		}
		await git(candidate, "update-ref", "HEAD", tip);
		// Tests can even replace their own .git. Publish only the pre-test commit from the untouched repository.
		await temporary(async dir => {
			await createCheckout({ branch, root: candidate, base: tip, scope: "." }, dir);
			signal.throwIfAborted();
			await verify(join(dir, "work"), signal);
		});
		signal.throwIfAborted();
		await clean(repo, start);
		await fetchCommits(root, candidate, [tip]);
		await clean(repo, start);
		signal.throwIfAborted();
		await git(root, "merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-edit", "--no-stat", "--quiet", tip);
		return tip;
	});
}
