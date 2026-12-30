import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyInContainer, type RuntimeImage } from "./container";

const run = promisify(execFile);

// Resolve the gate from the trusted *original commit*, not the worker's output.
// A project-specific check takes precedence. Unknown projects never pass by default.
export async function projectChecks(root: string, base: string, installed = false) {
	const read = async (args: string[]) => (await run("/usr/bin/git", args, { cwd: root,
		env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" } })).stdout;
	const files = (await read(["ls-tree", "--name-only", base, "--", "package.json", "package-lock.json", "bun.lock", "bun.lockb"])).split("\n");
	if (!files.includes("package.json")) return;
	const { scripts } = JSON.parse(await read(["show", `${base}:package.json`])) as { scripts?: Record<string, string> };
	const checks = [scripts?.check ? "check" : scripts?.typecheck ? "typecheck" : undefined, scripts?.test ? "test" : undefined].filter(Boolean);
	if (!checks.length) return;
	const bun = files.includes("bun.lock") || files.includes("bun.lockb");
	if (!bun && !files.includes("package-lock.json")) return;
	const commands = checks.map(key => `${bun ? "bun" : "npm"} run ${key}`);
	if (!installed) commands.unshift(bun ? "bun install --frozen-lockfile --ignore-scripts" : "npm ci --ignore-scripts --no-audit --no-fund");
	return commands.join(" && ");
}

export class CheckFailed extends Error {}

// agy stays native. Give the verification process a disposable home and deny writes
// outside it and the candidate, including through symlinks to the user's checkout.
async function verifyOnMac(root: string, command: string, signal: AbortSignal) {
	const temp = await mkdtemp(join(await realpath(tmpdir()), "omp-verify-"));
	try {
		const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "ROOT")) (subpath (param "TEMP")) (literal "/dev/null"))`;
		const path = ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin", ...["bun", "node", "npm"].flatMap(name => {
			const binary = Bun.which(name);
			return binary ? [binary.slice(0, binary.lastIndexOf("/"))] : [];
		})];
		await run("/usr/bin/sandbox-exec", ["-D", `ROOT=${root}`, "-D", `TEMP=${temp}`, "-p", profile, "/bin/sh", "-ec", command], {
			cwd: root, env: { PATH: [...new Set(path)].join(":"), HOME: temp, TMPDIR: temp, CI: "1", GIT_CONFIG_NOSYSTEM: "1" },
			signal, timeout: 300_000, maxBuffer: 4 << 20,
		});
	} finally { await rm(temp, { recursive: true, force: true }); }
}

export function verifier(command: string, claude: boolean, image?: RuntimeImage) {
	return async (root: string, signal: AbortSignal) => {
		try {
			if (claude) await verifyInContainer(root, command, signal, image);
			else await verifyOnMac(root, command, signal);
		} catch (error) {
			signal.throwIfAborted();
			const e = error as { stdout?: string; stderr?: string; code?: string | number };
			const tail = (e.stderr || e.stdout || "").replaceAll(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(-900);
			throw new CheckFailed(`Verification failed (${e.code ?? "interrupted"})${tail ? `: ${tail}` : ""}`);
		}
	};
}
