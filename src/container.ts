import { closeSync, constants, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:net";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { stateRoot } from "./store";
import { nativeEnv } from "./pickers";

const run = promisify(execFile);
export const baseImage = "omp-omnigent-worker:0.27.0-5";
export interface RuntimeImage { name: string; digest?: string; inputs?: string; automatic?: boolean }
const cli = "/usr/local/bin/container";
const label = "io.omp.omnigent.job";
const loopback = "127.0.0.1";
const uid = String(process.getuid?.());
const relay = join(import.meta.dir, "claude_relay.py");

function loginError(code: number | null) {
	if (code === 2) return new Error("Claude requires the default Mac Claude Code subscription. Check claude auth status; API keys and other profiles are not used.");
	if (code === 3) return new Error("Cannot read the default Claude Code login from the Mac Keychain. Check Keychain access and run /omni doctor.");
	if (code === 5) return new Error("The Mac Claude Code subscription expired and automatic renewal failed. Check connectivity and run /omni doctor. If it still fails, use claude auth login on the Mac.");
	return new Error("Could not start the local Omnigent Claude relay. Check the Omnigent 0.27 installation and Apple Container image.");
}

function macLogin() {
	if (process.env.CLAUDE_CONFIG_DIR) throw loginError(2);
	const env = nativeEnv();
	const omni = Bun.which("omni", env) ?? Bun.which("omnigent", env);
	if (!omni || !Bun.which("claude", env)) throw loginError(1);
	return { python: join(dirname(realpathSync(omni)), "python"),
		env: { ...env, OMP_OMNIGENT_STATE_DIR: realpathSync(stateRoot()) } };
}

// Only the shipped build context, never the caller's working directory.
export async function buildSandbox() {
	const context = join(import.meta.dir, "..", "container");
	// Apple Container 1.4.1 can stall with --quiet. Drain plain progress
	// without retaining a full compiler log in the OMP process.
	const child = spawn(cli, ["build", "--progress", "plain", "--cpus", "4", "--memory", "6G",
		"-f", join(context, "Containerfile"), "-t", baseImage, context],
		{ cwd: context, timeout: 30 * 60_000, stdio: ["ignore", "ignore", "pipe"] });
	let detail = "";
	child.stderr.setEncoding("utf8").on("data", chunk => { detail = (detail + chunk).slice(-1200); });
	await new Promise<void>((resolve, reject) => {
		child.once("error", error => reject(new Error(`Could not start Apple Container. Install ${cli}. ${error.message}`)));
		child.once("close", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`Could not build ${baseImage} (${signal ?? code}). Check container system start. ${detail.trim()}`));
		});
	});
	return `Built ${baseImage}. Check your Claude Code login with /omni doctor.`;
}

export async function checkContainer(signal: AbortSignal) {
	try {
		await run(cli, ["image", "inspect", baseImage], { signal, timeout: 8000 });
	} catch {
		throw new Error("Claude requires Apple Container. Run container system start, then /omni setup in OMP. No host fallback.");
	}
	const { python, env } = macLogin();
	try {
		await run(python, ["-I", relay, "--check"], { signal, env, cwd: "/", timeout: 30_000 });
	} catch (error) {
		signal.throwIfAborted();
		throw loginError(error instanceof Error && "code" in error && typeof error.code === "number" ? error.code : null);
	}
}

export interface Mounts { id: string; dir: string; repo: { scope: string }; image?: RuntimeImage }

function name(id: string) {
	if (!/^[0-9a-f]{16}$/.test(id)) throw new Error("Invalid Apple worker ID");
	return `omp-claude-${id}`;
}

function mount(source: string, target: string, readOnly = false) {
	if (!lstatSync(source).isDirectory() || realpathSync(source) !== source || /[,\n\r]/.test(source + target)) {
		throw new Error("Cannot securely mount that checkout in Apple Container");
	}
	return ["--mount", `type=bind,source=${source},target=${target}${readOnly ? ",readonly" : ""}`];
}

function baseArgs(id: string) {
	const mac = Object.values(networkInterfaces()).flatMap(group => group?.filter(a => !a.internal && a.family === "IPv4").map(a => a.address) ?? []);
	return ["run", "--progress", "none", "--name", name(id), "--label", `${label}=${id}`, "--memory", "4G", "--cpus", "2",
		"--cap-add", "NET_ADMIN", "--env", `MAC_ADDRS=${mac.join(" ")}`];
}

interface ContainerRow {
	configuration: {
		id: string; labels: Record<string, string>; creationDate: string;
		mounts: { source: string; destination: string }[];
	};
	status: { state: string; startedDate?: string };
}

async function inventory(): Promise<ContainerRow[]> {
	const { stdout } = await run(cli, ["ls", "-a", "--format", "json"], { timeout: 8000, maxBuffer: 8 << 20 });
	return JSON.parse(stdout);
}

function workspace(row: ContainerRow) {
	return row.configuration.mounts.find(m => m.destination === "/workspace")?.source;
}

export interface WorkerVM {
	id: string; project: string; work: string; created: string; started?: string; state: string; owner?: number; owned: boolean;
}

// A verifier also has a job label. Only workers mount this exact private
// checkout layout. A missing label is a reason to retain, never permission.
export async function workerVMs(root: string) {
	const result = new Map<string, WorkerVM>();
	for (const row of await inventory()) {
		const id = row.configuration.id.match(/^omp-claude-([0-9a-f]{16})$/)?.[1];
		if (!id) continue;
		const work = workspace(row);
		if (!work) continue;
		const project = basename(dirname(dirname(work)));
		if (!/^[0-9a-f]{64}$/.test(project) || work !== join(root, project, id, "work")) continue;
		const owner = row.configuration.labels?.[`${label}.owner`];
		result.set(id, { id, project, work, created: row.configuration.creationDate, started: row.status.startedDate,
			state: row.status.state, owned: row.configuration.labels?.[label] === id, owner: owner === undefined ? undefined : Number(owner) });
	}
	return result;
}

async function state(id: string, expected?: WorkerVM) {
	// Listing the entire fleet per start/stop overloads Apple Container in
	// parallel batches. Only a confirmed miss for this exact name means absent.
	const target = name(id);
	const result = await run(cli, ["inspect", target], { timeout: 8000 }).catch(error => {
		if (error.code === 1 && error.stderr?.trim() === `Error: container not found: ${target}`) return;
		throw error;
	});
	if (!result) return;
	const [row]: ContainerRow[] = JSON.parse(result.stdout);
	if (row?.configuration.id !== target || row.configuration.labels?.[label] !== id || expected && (workspace(row) !== expected.work ||
		row.configuration.creationDate !== expected.created || row.status.startedDate !== expected.started || row.status.state !== expected.state)) {
		throw new Error("Refusing to operate on a foreign or changed Apple container");
	}
	return row;
}

export async function stopContainer(id: string, remove = false, expected?: WorkerVM) {
	const before = await state(id, expected);
	if (!before) return;
	if (before.status.state !== "stopped") {
		try { await run(cli, ["stop", "-t", "2", name(id)], { timeout: 20_000 }); }
		catch (error) {
			// Apple Container can report failure after the guest has stopped.
			// Only accept a confirmed stop of this exact VM, never a replacement.
			const after = await state(id);
			if (!after) return;
			if (after.status.state !== "stopped" || after.configuration.creationDate !== before.configuration.creationDate ||
				workspace(after) !== workspace(before)) throw error;
		}
	}
	if (remove) {
		try { await run(cli, ["delete", name(id)], { timeout: 20_000 }); }
		catch (error) { if (await state(id)) throw error; }
	}
}

export async function imageDigest(tag: string, signal: AbortSignal) {
	if (!/^omp-omnigent-project:[0-9a-f]{12}-[0-9a-f]{16}$/.test(tag)) throw new Error("Invalid local project image name");
	const { stdout } = await run(cli, ["image", "inspect", tag], { signal, timeout: 8000 }).catch(error => {
		if (/not[ _-]?found|does not exist/i.test(error.stderr ?? "")) return { stdout: "[]" };
		throw error;
	});
	const [data] = JSON.parse(stdout);
	if (!data) return;
	const digest: string = data.configuration.descriptor.digest;
	if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid local project image digest");
	return digest;
}

async function checkedImage(selected: RuntimeImage | undefined, signal: AbortSignal) {
	if (!selected || selected.name === baseImage) return baseImage;
	if (!selected.digest || await imageDigest(selected.name, signal) !== selected.digest) {
		throw new Error("The prepared project image is missing or changed. Run /omni image build or /omni image reset.");
	}
	return selected.name;
}

// Dependency code runs as the worker behind the normal firewall. It receives
// two scratch mounts, never a user checkout, host environment, SSH or relay.
export async function buildProject(tag: string, temp: string, manifests: string[], signal: AbortSignal) {
	const id = randomUUID().replaceAll("-", "").slice(0, 16);
	const deps = join(temp, "deps");
	const scripts = join(temp, "scripts");
	const context = join(temp, "context");
	await run(cli, ["image", "inspect", baseImage], { signal, timeout: 8000 });
	try {
		await run(cli, [...baseArgs(id), "--rm", ...mount(scripts, "/workspace", true), ...mount(deps, "/opt/omp/project"),
			baseImage, uid, "/bin/sh", "/workspace/setup"], { signal, timeout: 300_000, maxBuffer: 4 << 20 });
	} catch (error) {
		await stopContainer(id, true);
		signal.throwIfAborted();
		const tail = (error as { stderr?: string }).stderr?.replaceAll(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(-650);
		throw new Error(`Dependency setup failed; selection unchanged. ${tail ?? ""}`);
	}
	for (const file of manifests) rmSync(join(deps, file), { force: true });
	// Apple's builder can silently omit nested COPY inputs. Send a single
	// archive: bsdtar records links without following them, and only the
	// Linux builder extracts it. The setup VM cannot touch the build context.
	await run("/usr/bin/tar", ["-cf", join(context, "deps.tar"), "-C", deps, "."],
		{ signal, timeout: 120_000, env: { COPYFILE_DISABLE: "1", PATH: "/usr/bin:/bin" } });
	await run(cli, ["build", "--progress", "plain", "--build-arg", `WORKER_UID=${uid}`, "-t", tag, "-f", join(context, "Containerfile"), context],
		{ signal, cwd: context, timeout: 300_000, maxBuffer: 8 << 20 });
	const digest = await imageDigest(tag, signal);
	if (!digest) throw new Error("Apple Container did not load the new image");
	return digest;
}

// Never run code from a Claude patch in the Mac process or in the credentialed VM.
export async function verifyInContainer(root: string, command: string, signal: AbortSignal, selected?: RuntimeImage) {
	const id = randomUUID().replaceAll("-", "").slice(0, 16);
	const image = await checkedImage(selected, signal);
	const script = image === baseImage ? command : `. /opt/omp/project-env\n${command}`;
	try {
		await run(cli, [...baseArgs(id), "--rm", ...mount(root, "/workspace"), image, uid, "/bin/sh", "-ec", script],
			{ signal, timeout: 300_000, maxBuffer: 4 << 20 });
	} catch (error) {
		await stopContainer(id, true);
		throw error;
	}
}

// Only doctor boots this disposable, credential-free probe. A host CLI
// update does not change the CLI installed in an already-built worker image.
export async function sandboxVersions(signal: AbortSignal) {
	const id = randomUUID().replaceAll("-", "").slice(0, 16);
	const { stdout } = await run(cli, [...baseArgs(id), "--rm", baseImage, uid, "/bin/sh", "-ec", "claude --version; omni --version; uv --version"],
		{ signal, timeout: 15_000 });
	return [baseImage, ...stdout.trim().split("\n")].join(" · ");
}

async function freePort() {
	const listener = createServer();
	return new Promise<number>((resolve, reject) => {
		listener.once("error", reject);
		listener.listen(0, loopback, () => {
			const addr = listener.address();
			listener.close();
			if (!addr || typeof addr === "string") reject(new Error("Could not reserve an Omnigent dashboard port"));
			else resolve(addr.port);
		});
	});
}

// OpenSSH supplies flow control for the dashboard, SSE, terminal and MCP. The
// model relay has its own VM-lifetime connection. No daemon listens on the network:
// both ends use fresh keys and the guest sshd reads only Apple Container exec's stdio.
async function forward(id: string, mcp: number, signal: AbortSignal) {
	const box = name(id);
	const tmp = mkdtempSync(join(tmpdir(), "omp-channel-"));
	let child: ChildProcess | undefined;
	try {
		const key = join(tmp, "identity");
		const known = join(tmp, "known_hosts");
		await run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { signal });
		const pub = readFileSync(key + ".pub", "utf8").split(" ").slice(0, 2).join(" ");
		// /run survives a stopped VM. Wait for this boot to exec its final
		// sleep under tini, not just for yesterday's sshd config to exist.
		const { stdout } = await run(cli, ["exec", box, "sh", "-ec", `
			for i in $(seq 1 100); do
				if pgrep -P 1 -u 0 -x sleep >/dev/null && test -s /run/hostkey.pub && /usr/sbin/sshd -t -f /run/omni-sshd 2>/dev/null; then
					printf '%s\\n' "$1" >/run/omni.pub
					exec cat /run/hostkey.pub
				fi
				sleep .05
			done
			echo 'Claude guest did not finish SSH host key setup' >&2; exit 1`, "sh", pub], { signal });
		const hostKey = stdout.match(/^ssh-ed25519 [A-Za-z0-9+/=]+/)?.[0];
		if (!hostKey) throw new Error("Missing Apple VM host key");
		writeFileSync(known, `${box} ${hostKey}\n`, { mode: 0o600 });
		const port = await freePort();
		// The forced guest command acknowledges the session after the forward
		// requests and releases the ports on EOF, even with open SSE connections.
		const ssh = ["-F", "/dev/null", "-T", "-i", key,
			"-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
			"-o", `UserKnownHostsFile=\"${known}\"`, "-o", "GlobalKnownHostsFile=/dev/null", "-o", "StrictHostKeyChecking=yes",
			"-o", "ConnectTimeout=10",
			"-o", `ProxyCommand=${cli} exec -i ${box} /usr/sbin/sshd -ie -f /run/omni-sshd`];
		const tunnel = child = spawn("/usr/bin/ssh", [...ssh,
			"-L", `${loopback}:${port}:${loopback}:6767`, "-R", `${loopback}:${mcp}:${loopback}:${mcp}`, `worker@${box}`],
			{ stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: homedir(), SHELL: "/bin/sh" } });
		let reason = "";
		tunnel.stderr.on("data", chunk => { reason = (reason + chunk).slice(-400); });
		const ended = new AbortController();
		await new Promise<void>((resolve, reject) => {
			const cancel = () => reject(signal.reason);
			signal.addEventListener("abort", cancel, { once: true });
			tunnel.once("error", reject);
			tunnel.once("exit", () => {
				signal.removeEventListener("abort", cancel);
				ended.abort(new Error("Apple worker tunnel disconnected"));
				reject(new Error(`Could not connect to isolated Omnigent: ${reason.trim()}`));
			});
			tunnel.stdout.once("data", data => {
				signal.removeEventListener("abort", cancel);
				if (data.toString() === "READY") resolve(); else reject(new Error("Unexpected worker handshake"));
			});
		});
		const removeKey = () => rmSync(tmp, { recursive: true, force: true });
		return { port, ended: ended.signal, close: () => { removeKey(); tunnel.kill(); },
			startHost: () => startHost(box, ssh, signal).finally(removeKey) };
	} catch (error) {
		child?.kill();
		rmSync(tmp, { recursive: true, force: true });
		throw error;
	}
}

const asWorker = ["/usr/bin/setpriv", "--reuid=worker", "--regid=worker", "--init-groups", "--no-new-privs", "--bounding-set=-all", "--"];

export function guest(id: string, args: string[], signal: AbortSignal) {
	return run(cli, ["exec", "-w", "/home/worker", name(id), ...asWorker, ...args], { signal, maxBuffer: 256 * 1024 });
}

async function startHost(box: string, ssh: string[], signal: AbortSignal) {
	const { python, env } = macLogin();
	// Only a readiness marker crosses back to OMP. The relay and its SSH
	// forward end when the VM stops, not when a journal owner disconnects.
	const child = spawn(python, ["-I", relay, box, ...ssh], {
		env, cwd: "/", detached: true, stdio: ["ignore", "pipe", "ignore"],
	});
	try {
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			child.once("error", () => reject(loginError(1)));
			child.once("exit", code => {
				signal.removeEventListener("abort", abort);
				reject(loginError(code));
			});
			child.stdout.once("data", data => {
				signal.removeEventListener("abort", abort);
				if (data.toString().trim() === "READY") resolve(); else reject(loginError(1));
			});
			if (signal.aborted) abort();
		});
		child.unref();
	} catch (error) {
		if (child.pid && child.exitCode === null) child.kill();
		throw error;
	} finally { child.stdout.destroy(); }
}

export const checkpointName = "claude-home.tar.gz";
const maxHome = 64 * 1024 * 1024;

export function hasCheckpoint(dir: string) {
	const file = lstatSync(join(dir, checkpointName), { throwIfNoEntry: false });
	if (!file) return false;
	if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o077) || !file.size || file.size > maxHome) {
		throw new Error("Unsafe or incomplete Claude checkpoint");
	}
	return true;
}

// Treat the guest home as opaque bytes. No new writable host mount, host tar
// extraction, root guest extraction, or whole-archive allocation in OMP.
async function homeStream(id: string, file: string, signal: AbortSignal, args: string[], output = false) {
	const fd = openSync(file, output ? "wx" : constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
	try {
		const child = Bun.spawn([cli, "exec", ...(output ? [] : ["-i"]), "-w", "/home/worker", name(id), ...asWorker, ...args],
			{ stdin: output ? "ignore" : fd, stdout: output ? fd : "ignore", stderr: "ignore", signal });
		if (await child.exited !== 0) throw new Error("Claude checkpoint transfer or verification failed");
		if (output) fsyncSync(fd);
	} finally { closeSync(fd); }
}

// Called only after stopIdle has confirmed that Claude has no active work.
// The checkout is captured after VM stop; only an idle result may commit this
// checkpoint and retire its disk under the project lock.
export async function checkpointGuest(job: Mounts, external: string, abort: AbortSignal) {
	const { id, dir } = job;
	const signal = AbortSignal.any([abort, AbortSignal.timeout(30_000)]);
	const running = await state(id);
	if (running?.status.state !== "running" || workspace(running) !== join(dir, "work") || !/^[a-f0-9-]{32,36}$/i.test(external)) {
		throw new Error("Cannot confirm the original Claude guest and conversation");
	}
	await guest(id, ["omni", "stop"], signal);
	const path = join(dir, checkpointName);
	const temp = `${path}.${randomUUID()}`;
	const discard = () => rmSync(temp, { force: true });
	try {
		// Cap the output in the guest even when a tool filled the home directory.
		await homeStream(id, temp, signal, ["/bin/bash", "-eo", "pipefail", "-c",
			`/usr/bin/tar --one-file-system -czf - . | /usr/bin/head -c ${maxHome + 1}`], true);
		if (lstatSync(temp).size > maxHome) throw new Error("Claude checkpoint exceeds 64 MiB");
		await homeStream(id, temp, signal, ["/usr/bin/tar", "--wildcards", "-tzf", "-",
			"./.omnigent/chat.db", `./.claude/projects/*/${external}.jsonl`]);
		return { discard, async retire() {
			const stopped = await state(id);
			if (stopped?.status.state !== "stopped" || workspace(stopped) !== workspace(running) ||
				stopped.configuration.creationDate !== running.configuration.creationDate) throw new Error("Claude guest changed");
			renameSync(temp, path);
			// Never force removal or stop a VM which has since been restarted.
			await run(cli, ["delete", name(id)], { timeout: 20_000 });
		} };
	} catch (error) { discard(); throw error; }
}

export async function connectGuest(job: Mounts, endpoint: string, signal: AbortSignal, readOnly = false,
	mode: "new" | "resume" | "pending" = "new") {
	const port = Number(new URL(endpoint).port);
	if (port < 1024 || port === 6767 || port === 6768 || !/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]{36}$/.test(endpoint)) {
		throw new Error("Invalid OMP coordination port");
	}
	const { id, dir, repo: { scope } } = job;
	const work = join(dir, "work");
	const mounts = [...mount(work, "/workspace", readOnly || scope !== "."), ...mount(join(dir, "attachments"), "/attachments", true)];
	if (scope !== ".") {
		if (scope.split("/").some(p => ["", ".", ".."].includes(p))) throw new Error("Invalid worker scope");
		if (!readOnly) mounts.push(...mount(join(work, scope), `/workspace/${scope}`));
	}
	const existing = await state(id);
	const status = existing?.status.state;
	if (existing && workspace(existing) !== work) throw new Error("Claude container checkout changed");
	const saved = mode === "resume" && hasCheckpoint(dir);
	if (!status) {
		if (mode !== "new" && !saved) throw new Error("Original Claude container and checkpoint missing. No prompt sent.");
		const image = await checkedImage(job.image, signal);
		await run(cli, [...baseArgs(id), "--label", `${label}.owner=${process.pid}`, "--detach", ...mounts, image, uid, "runner"], { signal, timeout: 45_000 });
	} else if (status === "stopped") await run(cli, ["start", name(id)], { signal });
	else if (status !== "running") throw new Error("Apple worker is not ready");
	const restoring = saved && !existing;
	const { startHost, ...channel } = await forward(id, port, signal).catch(async error => {
		if (restoring) await stopContainer(id, true);
		throw error;
	});
	try {
		const path = join(dir, checkpointName);
		if (restoring) {
			try { await homeStream(id, path, signal, ["/usr/bin/tar", "--no-same-owner", "--no-same-permissions", "-xzf", "-"]); }
			catch (error) { await stopContainer(id, true); throw error; }
		}
		const { stdout } = await guest(id, ["hostname"], signal);
		return { ...channel, hostname: stdout.trim(), workspace: join("/workspace", scope),
			// Keep the only known-good snapshot through startup. A surviving VM
			// takes precedence only after prepare() confirms its native identity.
			consumeCheckpoint: saved ? () => rmSync(path) : undefined,
			start: async () => {
				if (status !== "running") await startHost();
				for (;;) {
					channel.ended.throwIfAborted();
					const reply = await fetch(`http://${loopback}:${channel.port}/v1/hosts`, { redirect: "error", signal }).catch(() => undefined);
					if (reply?.ok) {
						// On restart the DB still says "online" from the last boot.
						// Only a live 0.27 daemon advertises its handshake capabilities.
						const { hosts } = await reply.json() as { hosts: { name: string; status: string; long_session_messages_supported: boolean }[] };
						if (hosts.some(h => h.name === stdout.trim() && h.status === "online" && h.long_session_messages_supported)) return;
					}
					await delay(250, undefined, { signal });
				}
			},
		};
	} catch (error) { channel.close(); throw error; }
}
