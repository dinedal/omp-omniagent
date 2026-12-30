import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { identity } from "./store";

type Repo = { root: string; branch: string; base: string; scope: string };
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

async function run(cwd: string, args: string[], input?: string, noMatch = false) {
	const proc = Bun.spawn(["/usr/bin/git", ...options, ...args], {
		cwd, env, stdin: input ? Buffer.from(input) : "ignore", stdout: "pipe", stderr: "pipe",
	});
	const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).bytes(), new Response(proc.stderr).text()]);
	if (code && !(noMatch && code === 1)) {
		throw new Error(`Git ${args[0]} failed: ${err.replaceAll(/[\x00-\x1f]/g, " ").trim().slice(0, 400)}`);
	}
	return out;
}

async function git(cwd: string, ...args: string[]) {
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

export async function createCheckout(repo: Repo, dir: string): Promise<void> {
	const work = join(dir, "work");
	await mkdir(work, { mode: 0o700 });
	await init(work, repo.root, repo.base);
	await git(work, "checkout", "-q", "-b", "omnigent", repo.base);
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
		await init(root, repo.root, repo.base);
		await git(root, "read-tree", repo.base);
		await snapshot(root, resolve(dir, "work"), repo.base);
		const paths = await review(root, repo.base, repo.scope);
		const patch = await run(root, ["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", repo.base, "--"]);
		await writeFile(join(dir, "changes.patch"), patch, { mode: 0o600 });
		return paths;
	});
}

async function clean(repo: Repo, expected?: string) {
	const { root } = repo;
	const state = await readdir(await git(root, "rev-parse", "--absolute-git-dir"));
	if (state.some(name => /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|sequencer|rebase-apply|rebase-merge|index\.lock)$/.test(name))) {
		throw new Error("Cannot integrate during another Git operation");
	}
	const config = records(await run(root, ["config", "--null", "--list", "--name-only"]));
	if (config.some(key => /^filter\..+\.(clean|smudge|process|required)$/.test(key) || key === `branch.${repo.branch}.mergeoptions`)) {
		throw new Error("Cannot safely integrate with local Git filters or custom merge options");
	}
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
			await createCheckout({ ...repo, root: candidate, base: tip, scope: "." }, dir);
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
