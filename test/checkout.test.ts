import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture, createCheckout, dependencyInputs, integrate, prepareSnapshot, repository } from "../src/checkout";

const fixtures: string[] = [];
afterEach(() => {
	for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	const p = Bun.spawnSync(["/usr/bin/git", ...args], { cwd, env: {
		PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
	} });
	if (p.exitCode) throw new Error(p.stderr.toString());
	return p.stdout.toString().replace(/\n$/, "");
}

function fixture() {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "checkout-"));
	fixtures.push(dir);
	const root = join(dir, "source project\n");
	mkdirSync(root);
	git(root, "init", "-q", "--template=", "-b", "main");
	git(root, "config", "user.name", "Fixture");
	git(root, "config", "user.email", "fixture@example.invalid");
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src/a"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n");
	writeFileSync(join(root, "b"), "old\n");
	writeFileSync(join(root, ".gitignore"), "junk/\n*.tmp\n");
	symlinkSync("src/a", join(root, "link"));
	git(root, "add", ".");
	git(root, "commit", "-qm", "base");
	return root;
}

async function worker(cwd: string, id = "one") {
	const repo = await repository(cwd);
	const dir = mkdtempSync(join(repo.root, "..", "job "));
	await createCheckout(repo, dir);
	return { repo, id, dir, work: join(dir, "work") };
}

function commit(root: string, name: string, text: string) {
	writeFileSync(join(root, name), text);
	git(root, "add", "--", name);
	git(root, "commit", "-qm", name);
}

const signal = new AbortController().signal;

test("requires a committed, named Git branch and isolates the pinned tree from staged, unstaged and untracked data", async () => {
	const root = fixture();
	const repo = await repository(join(root, "src"));
	expect(repo).toEqual({ root, scope: "src", branch: "main", base: git(root, "rev-parse", "HEAD") });
	await expect(repository(join(root, ".."))).rejects.toThrow();
	commit(root, "b", "new tip");
	writeFileSync(join(root, "b"), "staged");
	git(root, "add", "b");
	writeFileSync(join(root, "b"), "unstaged");
	writeFileSync(join(root, "private"), "secret");
	const dir = mkdtempSync(join(root, "..", "job-"));
	await createCheckout(repo, dir);
	const work = join(dir, "work");
	expect(git(work, "rev-parse", "HEAD")).toBe(repo.base);
	expect(git(work, "remote")).toBe("");
	expect(existsSync(join(work, ".git/objects/info/alternates"))).toBe(false);
	expect(existsSync(join(work, "private"))).toBe(false);
	expect(readFileSync(join(work, "b"), "utf8")).toBe("old\n");
	git(root, "checkout", "-q", "--detach");
	await expect(repository(root)).rejects.toThrow(/detached/);
	git(work, "checkout", "-q", "--orphan", "unborn");
	await expect(repository(work)).rejects.toThrow();
	rmSync(join(root, "link"));
	mkdirSync(join(root, "link"));
	const alias = mkdtempSync(join(root, "..", "alias-"));
	await expect(createCheckout({ ...repo, scope: "link" }, alias)).rejects.toThrow(/scope/);
});

test("pin a non-HEAD commit and freeze an exact binary snapshot; export only worker edits even if its .git is gone", async () => {
	const root = fixture();
	const baseSha = git(root, "rev-parse", "HEAD");
	writeFileSync(join(root, "src/a"), "seed\n");
	writeFileSync(join(root, "src/new"), "supplied\n");
	writeFileSync(join(root, "requirements.txt"), "example==1\n");
	writeFileSync(join(root, "bin"), Buffer.from([0, 255, 41]));
	chmodSync(join(root, "bin"), 0o755);
	rmSync(join(root, "b"));
	git(root, "add", "-A");
	const treeSha = git(root, "write-tree");
	const patch = git(root, "diff", "--cached", "--binary", "--full-index", "--no-renames", baseSha) + "\n";
	writeFileSync(join(root, "candidate.patch"), patch);
	git(root, "commit", "-qm", "candidate");
	commit(root, "src/a", "unrelated tip\n");
	writeFileSync(join(root, "dirty"), "local only");
	const before = git(root, "status", "--porcelain");
	const pin = await prepareSnapshot(root, { baseSha });
	const seed = await prepareSnapshot(join(root, "src"), { baseSha, snapshotPatch: "candidate.patch", treeSha });
	expect(seed.info.patchSha256).toBe(new Bun.CryptoHasher("sha256").update(patch).digest("hex"));
	expect(seed.info.inputs).not.toBe(pin.info.inputs);
	writeFileSync(join(root, "candidate.patch"), "changed after registration");
	for (const snapshot of [pin, seed, seed]) {
		const repo = { ...await repository(root), base: baseSha, snapshot: snapshot.info };
		const dir = mkdtempSync(join(root, "..", "snapshot-"));
		await createCheckout(repo, dir, snapshot);
		const work = join(dir, "work");
		expect(git(work, "rev-parse", "HEAD")).toBe(snapshot.info.headSha);
		expect(git(work, "status", "--porcelain")).toBe("");
		expect(existsSync(join(work, "candidate.patch")) || existsSync(join(work, "dirty"))).toBe(false);
		if (snapshot === pin) {
			expect(git(work, "rev-parse", "HEAD")).toBe(baseSha);
			expect(existsSync(join(work, "src/new"))).toBe(false);
			continue;
		}
		expect(git(work, "rev-parse", "HEAD^{tree}")).toBe(treeSha);
		expect(git(work, "rev-parse", "HEAD^")).toBe(baseSha);
		expect(readFileSync(join(work, "bin"))).toEqual(Buffer.from([0, 255, 41]));
		expect(readFileSync(join(work, "requirements.txt"), "utf8")).toBe("example==1\n");
		expect(existsSync(join(work, "b"))).toBe(false);
		expect(await capture(repo, dir)).toEqual([]);
		commit(work, "src/new", "authored\n");
		writeFileSync(join(work, "addition"), "worker only\n");
		rmSync(join(work, ".git"), { recursive: true });
		expect(await capture(repo, dir)).toEqual(["addition", "src/new"]);
		const delta = readFileSync(join(dir, "changes.patch"), "utf8");
		expect(delta).toContain("-supplied\n+authored");
		expect(delta).toContain("+worker only");
		expect(delta).not.toMatch(/requirements\.txt|src\/a|GIT binary patch/);
	}
	expect(git(root, "status", "--porcelain")).toBe(before);
	expect(git(root, "rev-parse", "HEAD")).not.toBe(baseSha);
}, 20000);

test("stage privately in the OMP checkout's own Git directory, including linked worktrees, then delete the input before launch", async () => {
	const root = fixture();
	const candidate = join(root, "..", "candidate");
	git(root, "worktree", "add", "-q", "-b", "candidate", candidate);
	writeFileSync(join(candidate, "src/new"), "dependency\n");
	git(candidate, "add", "src/new");
	const patch = git(candidate, "diff", "--cached", "--binary", "--full-index", "--no-renames", "HEAD") + "\n";
	const treeSha = git(candidate, "write-tree");
	const snapshotPatch = "git-dir:omp-omniagent/run/candidate.patch";
	for (const from of [root, candidate]) {
		const gitdir = git(from, "rev-parse", "--absolute-git-dir");
		const scratch = join(gitdir, "omp-omniagent/run");
		const status = git(from, "status", "--porcelain");
		mkdirSync(scratch, { recursive: true, mode: 0o700 });
		writeFileSync(join(scratch, "candidate.patch"), patch);
		const seed = await prepareSnapshot(join(from, "src"), { snapshotPatch, treeSha });
		rmSync(scratch, { recursive: true });
		const dir = mkdtempSync(join(root, "..", "job-"));
		const repo = { ...await repository(from), snapshot: seed.info };
		await createCheckout(repo, dir, seed);
		const work = join(dir, "work");
		expect(readFileSync(join(work, "src/new"), "utf8")).toBe("dependency\n");
		expect(existsSync(join(work, ".git/omp-omniagent"))).toBe(false);
		writeFileSync(join(work, "result"), "worker\n");
		expect(await capture(repo, dir)).toEqual(["result"]);
		git(candidate, "apply", "--check", join(dir, "changes.patch"));
		expect(git(from, "status", "--porcelain")).toBe(status);
	}
	const metadata = git(root, "rev-parse", "--absolute-git-dir");
	writeFileSync(join(metadata, "elsewhere.patch"), patch);
	symlinkSync(metadata, join(metadata, "omp-omniagent/linked"));
	for (const path of ["elsewhere.patch", "omp-omniagent/../elsewhere.patch", "omp-omniagent/linked/elsewhere.patch"]) {
		await expect(prepareSnapshot(root, { snapshotPatch: `git-dir:${path}` })).rejects.toThrow(/snapshotPatch/);
	}
}, 15000);

test("reject missing bases, noncanonical or wrong snapshot bytes, mismatched trees and unsafe input files before launch", async () => {
	const root = fixture();
	const baseSha = git(root, "rev-parse", "HEAD");
	const snapshotPatch = "candidate.patch";
	const prepare = (opts = {}) => prepareSnapshot(root, { baseSha, snapshotPatch, ...opts });
	await expect(prepareSnapshot(root, {})).rejects.toThrow(/baseSha|snapshotPatch/);
	for (const invalid of ["main", "HEAD", "--help", baseSha.slice(0, 8), "f".repeat(40), git(root, "rev-parse", "HEAD:b")]) {
		await expect(prepareSnapshot(root, { baseSha: invalid })).rejects.toThrow(/baseSha/);
	}
	await expect(prepare()).rejects.toThrow(/snapshotPatch/);
	symlinkSync("src/a", join(root, snapshotPatch));
	for (const path of [snapshotPatch, "../private", join(root, "b"), ".git/config"]) {
		await expect(prepare({ snapshotPatch: path })).rejects.toThrow(/snapshotPatch/);
	}
	rmSync(join(root, snapshotPatch));
	writeFileSync(join(root, "src/a"), "updated\n");
	const raw = git(root, "diff", "--binary", "--full-index", "--no-renames") + "\n";
	writeFileSync(join(root, snapshotPatch), raw);
	await expect(prepare({ patchSha256: "a".repeat(64) })).rejects.toThrow(/patchSha256/);
	await expect(prepare({ treeSha: baseSha })).rejects.toThrow(/treeSha/);
	for (const patch of ["", "not a patch", raw.replace("+updated", "+tampered"), raw.replace(/index [a-f0-9]+/, `index ${"f".repeat(40)}`)]) {
		writeFileSync(join(root, snapshotPatch), patch);
		await expect(prepare()).rejects.toThrow(/snapshotPatch/);
	}
	writeFileSync(join(root, snapshotPatch), raw);
	commit(root, "src/a", "wrong baseline\n");
	await expect(prepare({ baseSha: git(root, "rev-parse", "HEAD") })).rejects.toThrow(/snapshotPatch/);
	symlinkSync("../private", join(root, "escape"));
	git(root, "add", "escape");
	writeFileSync(join(root, snapshotPatch), git(root, "diff", "--cached", "--binary", "--full-index", "--no-renames") + "\n");
	await expect(prepare({ baseSha: git(root, "rev-parse", "HEAD") })).rejects.toThrow(/symlink/);
}, 20000);

test("project image inputs use committed root manifests, not dirty files, config, or symlinks", async () => {
	const root = fixture();
	commit(root, "requirements.txt", "humanize==4.12.1\n");
	const inputs = await dependencyInputs(root, "HEAD");
	commit(root, "src/code", "a source-only change");
	expect((await dependencyInputs(root, "HEAD")).key).toBe(inputs.key);
	writeFileSync(join(root, "requirements.txt"), "uncommitted");
	writeFileSync(join(root, ".env"), "private");
	const dst = join(root, "inputs");
	mkdirSync(dst);
	await inputs.copyTo(dst);
	expect(inputs.names).toEqual(["requirements.txt"]);
	expect(readFileSync(join(dst, "requirements.txt"), "utf8")).toBe("humanize==4.12.1\n");
	expect(existsSync(join(dst, ".env"))).toBe(false);
	commit(root, "requirements.txt", "updated\n");
	expect((await dependencyInputs(root, "HEAD")).key).not.toBe(inputs.key);
	symlinkSync(".env", join(root, "package.json"));
	git(root, "add", "package.json");
	git(root, "commit", "-qm", "symlink");
	await expect(dependencyInputs(root, "HEAD")).rejects.toThrow(/regular files/);
});

test("a private checkout contains the pinned tree but not deleted historical objects; publication keeps source history", async () => {
	const root = fixture();
	const original = git(root, "rev-parse", "HEAD");
	const oldBlob = git(root, "rev-parse", "HEAD:b");
	commit(root, "b", "replacement\n");
	const job = await worker(root);
	expect(readFileSync(join(job.work, "b"), "utf8")).toBe("replacement\n");
	const objects = git(job.work, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
	expect(objects).not.toContain(oldBlob);
	expect(objects).not.toContain(original);
	writeFileSync(join(job.work, "b"), "verified\n");
	await capture(job.repo, job.dir);
	await integrate([job], async candidate => {
		expect(readFileSync(join(candidate, "b"), "utf8")).toBe("verified\n");
	}, signal);
	expect(git(root, "rev-parse", "HEAD^^")).toBe(original);
	expect(git(root, "rev-parse", "--is-shallow-repository")).toBe("false");
});

test("captures final bytes, both rename paths, executable mode and worker commits without trusting worker metadata", async () => {
	const root = fixture();
	const job = await worker(root);
	const { work, dir, repo } = job;
	commit(work, "src/a", "committed\n");
	const special = '-\nquote"\t\\slash';
	renameSync(join(work, "b"), join(work, special));
	chmodSync(join(work, special), 0o755);
	const binary = Buffer.from([0, 255, 128, 0, 17]);
	writeFileSync(join(work, "bytes"), binary);
	writeFileSync(join(work, "discard.tmp"), "ignored");
	mkdirSync(join(work, "junk"));
	symlinkSync(root, join(work, "junk", "ignored"));
	const marker = join(dir, "executed");
	git(work, "config", "core.fsmonitor", `touch '${marker}'`);
	git(work, "config", "filter.bad.clean", `touch '${marker}'`);
	writeFileSync(join(work, ".gitattributes"), "* filter=bad -diff working-tree-encoding=UTF-16\n");
	rmSync(join(work, ".git/objects"), { recursive: true });
	expect(await capture(repo, dir)).toEqual([special, ".gitattributes", "b", "bytes", "src/a"]);
	expect(existsSync(marker)).toBe(false);
	await expect(integrate([job], async () => { throw new Error("unexpected verify"); }, signal)).rejects.toThrow(/gitattributes/);
	rmSync(join(work, ".git"), { recursive: true });
	symlinkSync(join(root, ".git"), join(work, ".git"));
	rmSync(join(work, ".gitattributes"));
	writeFileSync(join(work, ":(glob)*"), "literal");
	expect(await capture(repo, dir)).toEqual([special, ":(glob)*", "b", "bytes", "src/a"]);
	mkdirSync(join(root, ".git/hooks"));
	writeFileSync(join(root, ".git/hooks/post-merge"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
	const tip = await integrate([job], async candidate => {
		expect(readFileSync(join(candidate, "bytes"))).toEqual(binary);
		expect(readFileSync(join(candidate, ":(glob)*"), "utf8")).toBe("literal");
		expect(git(candidate, "ls-files", "--stage", "--", special)).toStartWith("100755 ");
		expect(existsSync(join(candidate, "b"))).toBe(false);
		commit(candidate, "src/a", "mutated test tree");
		rmSync(join(candidate, ".git"), { recursive: true });
	}, signal);
	expect(git(root, "rev-parse", "HEAD")).toBe(tip);
	expect(git(root, "status", "--porcelain")).toBe("");
	expect(readFileSync(join(root, "bytes"))).toEqual(binary);
	expect(readFileSync(join(root, "src/a"), "utf8")).toBe("committed\n");
	expect(existsSync(marker)).toBe(false);
}, 30000);

test("rejects scope escapes, metadata aliases, nested repositories, symlink swaps and traversal", async () => {
	const root = fixture();
	const { work, repo, dir } = await worker(join(root, "src"));
	renameSync(join(work, "b"), join(work, "src/b"));
	await expect(capture(repo, dir)).rejects.toThrow(/scope/);
	renameSync(join(work, "src/b"), join(work, "b"));
	for (const name of [".git", ".GiT", ".git."]) {
		mkdirSync(join(work, "src", name));
		await expect(capture(repo, dir)).rejects.toThrow(/Unsafe/);
		rmSync(join(work, "src", name), { recursive: true });
	}
	symlinkSync(root, join(work, "src/new"));
	await expect(capture(repo, dir)).rejects.toThrow(/symlink/);
	rmSync(join(work, "src/new"));
	rmSync(join(work, "link"));
	symlinkSync("../outside", join(work, "link"));
	await expect(capture(repo, dir)).rejects.toThrow(/symlink/);
	rmSync(join(work, "link"));
	symlinkSync("src/a", join(work, "link"));
	rmSync(join(work, "src"), { recursive: true });
	symlinkSync(root, join(work, "src"));
	await expect(capture(repo, dir)).rejects.toThrow(/symlink/);
	rmSync(work, { recursive: true });
	symlinkSync(root, work);
	await expect(capture(repo, dir)).rejects.toThrow(/directory/);
}, 30000);

test("publishing rechecks scope and Git modes, even for a substituted patch", async () => {
	const root = fixture();
	const job = await worker(join(root, "src"));
	const { dir, work, repo } = job;
	const unexpected = async () => { throw new Error("unexpected verify"); };
	const patch = join(dir, "changes.patch");
	writeFileSync(join(work, "b"), "outside\n");
	writeFileSync(patch, git(work, "diff", "--binary", "--full-index", "--", "b") + "\n");
	await expect(integrate([job], unexpected, signal)).rejects.toThrow(/scope/);
	symlinkSync("../../parent", join(work, "src/link"));
	git(work, "add", "src/link");
	writeFileSync(patch, git(work, "diff", "--cached", "--binary", "--full-index", "--", "src/link") + "\n");
	await expect(integrate([job], unexpected, signal)).rejects.toThrow(/symlink/);
	git(work, "update-index", "--add", "--cacheinfo", `160000,${repo.base},src/nested`);
	writeFileSync(patch, git(work, "diff", "--cached", "--binary", "--full-index", "--", "src/nested") + "\n");
	await expect(integrate([job], unexpected, signal)).rejects.toThrow(/gitlink/);
	expect(git(root, "rev-parse", "HEAD")).toBe(repo.base);
	expect(git(root, "status", "--porcelain")).toBe("");
}, 30000);

test("combines workers once on top of compatible drift, one commit per worker", async () => {
	const root = fixture();
	const a = await worker(join(root, "src"));
	const b = await worker(root, "two");
	const base = readFileSync(join(root, "src/a"), "utf8");
	writeFileSync(join(a.work, "src/a"), base.replace("one", "first"));
	writeFileSync(join(b.work, "b"), "second\n");
	await capture(a.repo, a.dir);
	await capture(b.repo, b.dir);
	commit(root, "src/a", base.replace("ten", "last"));
	const start = git(root, "rev-parse", "HEAD");
	let checks = 0;
	const tip = await integrate([a, b], async (candidate, passed) => {
		checks++;
		expect(passed).toBe(signal);
		expect(readFileSync(join(candidate, "src/a"), "utf8")).toBe(base.replace("one", "first").replace("ten", "last"));
		expect(readFileSync(join(candidate, "b"), "utf8")).toBe("second\n");
		expect(git(root, "rev-parse", "HEAD")).toBe(start);
	}, signal);
	expect(checks).toBe(1);
	expect(git(root, "rev-parse", `${tip}~2`)).toBe(start);
	expect(git(root, "log", "-2", "--format=%s")).toBe("Omnigent: two\nOmnigent: one");
}, 30000);

test("verification failure, abort, a moved target and conflict leave the checkout alone and patch retryable", async () => {
	const root = fixture();
	const job = await worker(root);
	writeFileSync(join(job.work, "b"), "worker\n");
	await capture(job.repo, job.dir);
	const patch = readFileSync(join(job.dir, "changes.patch"));
	await expect(integrate([job], async () => { throw new Error("failed tests"); }, signal)).rejects.toThrow(/failed tests/);
	const controller = new AbortController();
	await expect(integrate([job], async () => controller.abort(new Error("cancelled")), controller.signal)).rejects.toThrow(/cancelled/);
	expect(git(root, "rev-parse", "HEAD")).toBe(job.repo.base);
	await expect(integrate([job], async () => commit(root, "b", "user\n"), signal)).rejects.toThrow(/moved/);
	const moved = git(root, "rev-parse", "HEAD");
	await expect(integrate([job], async () => { throw new Error("unexpected verify"); }, signal)).rejects.toThrow(/Conflict/);
	expect(git(root, "rev-parse", "HEAD")).toBe(moved);
	expect(readFileSync(join(root, "b"), "utf8")).toBe("user\n");
	expect(git(root, "status", "--porcelain")).toBe("");
	expect(readFileSync(join(job.dir, "changes.patch"))).toEqual(patch);
}, 30000);

test("preserves staged, unstaged, untracked and ignored collisions, including edits made during verification", async () => {
	const root = fixture();
	const job = await worker(root);
	writeFileSync(join(job.work, "b"), "worker\n");
	writeFileSync(join(job.work, "new"), "worker\n");
	await capture(job.repo, job.dir);
	const unexpected = async () => { throw new Error("unexpected verify"); };
	writeFileSync(join(root, "new"), "untracked");
	await expect(integrate([job], unexpected, signal)).rejects.toThrow(/clean/);
	expect(readFileSync(join(root, "new"), "utf8")).toBe("untracked");
	mkdirSync(join(root, ".git/info"), { recursive: true });
	writeFileSync(join(root, ".git/info/exclude"), "new\n");
	await expect(integrate([job], async () => {}, signal)).rejects.toThrow();
	expect(readFileSync(join(root, "new"), "utf8")).toBe("untracked");
	rmSync(join(root, "new"));
	await expect(integrate([job], async () => {
		writeFileSync(join(root, "b"), "staged");
		git(root, "add", "b");
		writeFileSync(join(root, "b"), "unstaged");
	}, signal)).rejects.toThrow(/clean/);
	await expect(integrate([job], unexpected, signal)).rejects.toThrow(/clean/);
	expect(git(root, "show", ":b")).toBe("staged");
	expect(readFileSync(join(root, "b"), "utf8")).toBe("unstaged");
	expect(git(root, "rev-parse", "HEAD")).toBe(job.repo.base);
}, 30000);
