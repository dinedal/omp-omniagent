import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { Binding } from "./native";

export interface Journal {
	binding: Binding;
	work?: { id: string; source: string; pinned?: boolean; targetId?: string };
	// Never persist prompt text or tool payloads. The frontier is saved before dispatch.
	pending?: { key: string; cursor?: string; inputId?: string };
	cancelled?: { key: string; external?: string };
	last?: { key: string; responseId?: string; observed?: string; external?: string; effort?: string; guidance?: string };
}

export function identity(...parts: string[]) {
	const hash = createHash("sha256");
	for (const part of parts) hash.update(String(part.length)).update(":").update(part);
	return hash.digest("hex");
}

export function statePath() {
	return process.env.OMP_OMNIGENT_STATE_DIR ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "omp-omniagent");
}

export function stateRoot() {
	const root = statePath();
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const info = lstatSync(root);
	if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
		throw new Error("Omnigent state directory must be a private directory owned by this user (0700)");
	}
	return root;
}

export function project(root: string) {
	const dir = join(realpathSync(stateRoot()), identity(root));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (realpathSync(dir) !== dir) throw new Error("Unsafe Omnigent state folder");
	return dir;
}

export function read<T>(file: string): T | undefined {
	try { return JSON.parse(readFileSync(file, "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function processAlive(pid: number) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return true; // Unknown ownership is not evidence of abandonment.
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class LockBusy extends Error {}

// A kernel lock survives competing OMP processes and releases on EOF, including a crash.
// GC never queues behind an integration; the next pass will see the finished job.
export async function lockFile<T>(file: string, seconds: number, action: () => Promise<T>): Promise<T> {
	const lock = spawn("/usr/bin/lockf", ["-k", "-t", String(seconds), file, "/bin/sh", "-c", "echo locked; exec /bin/cat >/dev/null"],
		{ stdio: ["pipe", "pipe", "ignore"] });
	const released = new Promise<void>(resolve => lock.once("close", () => resolve()));
	try {
		await new Promise<void>((resolve, reject) => {
			lock.once("error", reject);
			lock.once("exit", code => reject(code === 75 ? new LockBusy("Worktree lock busy") : new Error("Could not lock Omnigent state")));
			lock.stdout.once("data", () => resolve());
		});
		return await action();
	} finally {
		lock.stdin.end();
		await released;
	}
}

export function savePrivate(path: string, record: object) {
	const temp = `${path}.${randomUUID()}`;
	writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
	renameSync(temp, path);
}

export class Store {
	readonly path: string;
	constructor(readonly workspace: string, session: string) {
		this.path = join(stateRoot(), identity(workspace, session) + ".json");
	}

	load() { return Store.read(this.path, this.workspace); }

	static read(path: string, workspace: string): Journal | undefined {
		let record: Journal;
		try { record = JSON.parse(readFileSync(path, "utf8")); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw new Error("Cannot read Omnigent binding; do not replay this task before checking its dashboard");
		}
		const binding = record?.binding;
		if (!binding || (record.work?.source ?? binding.workspace) !== workspace ||
			(record.work && !/^[a-f0-9]{16}$/.test(record.work.id)) || !/^[0-9a-f]{32}$/.test(binding.id) || !binding.host ||
			!["claude-native", "antigravity-native"].includes(binding.route?.harness) || !binding.url) {
			throw new Error("Invalid Omnigent session binding");
		}
		return record;
	}

	save(record: Journal) {
		savePrivate(this.path, record);
	}

	forget() {
		try { unlinkSync(this.path); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
}
