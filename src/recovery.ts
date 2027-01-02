import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { dashboard, snapshot, trustedWorkspace } from "./api";
import { hasCheckpoint, workerVMs } from "./container";
import { allowFollowUp, refreshJob, retainedWorker, type Job } from "./jobs";
import type { PreparedSnapshot } from "./checkout";
import { assertOwner, idle } from "./native";
import { nativeEnv, omnigentPython } from "./pickers";
import { stateRoot, type Journal } from "./store";
import { excerpt, type Transcripts } from "./transcript";

const run = promisify(execFile);
interface Observation { idle: boolean; otherInput?: boolean; length?: number; answer?: string }

async function observe(id: string, external: string, key: string, answer: boolean, signal: AbortSignal): Promise<Observation | undefined> {
	try {
		const args = ["-I", join(import.meta.dir, "agy_status.py"), id, external, key, answer ? "answer" : "status"];
		const { stdout } = await run(omnigentPython(), args, { signal, timeout: 5000, cwd: "/", env: { ...nativeEnv(), LC_ALL: "C" } });
		return JSON.parse(stdout) ?? undefined;
	} catch {
		signal.throwIfAborted();
		return undefined; // A missing or unresponsive pane is never evidence of completion.
	}
}

async function agyState(record: Journal, signal: AbortSignal) {
	const { binding } = record;
	const state = await snapshot(binding.id, signal);
	assertOwner(binding, state, record.cancelled?.external ?? record.last?.external);
	return state;
}

// This is evidence for the operator, not a completion receipt: a new input
// submitted through the native UI does not belong to the interrupted OMP turn.
export async function inspectRetained(cwd: string, book: Transcripts, agent: string, offset?: number) {
	const target = book.latest(agent);
	if (!target || !["interrupted", "unconfirmed", "failed", "resumable"].includes(target.status)) return "";
	const { job, journal } = await retainedWorker(cwd, target);
	if (job.harness !== "antigravity-native") {
		const lines = ["Claude's terminal is available only inside its original Apple Container."];
		if (journal.pending?.inputId) lines.push("Native input acknowledged; completion unconfirmed. Do not resend.");
		// A failed follow-up must not make an earlier export invisible or
		// misrepresent that earlier patch as the result of the pending turn.
		if (job.repo.snapshot && journal.pending && journal.last) {
			const path = join(job.dir, "changes.patch");
			const file = lstatSync(path, { throwIfNoEntry: false });
			if (file?.isFile() && file.size) lines.push(`retainedPatch=${path} · earlier turn only, not the pending changes. Review separately.`);
		}
		return lines.join("\n");
	}
	const link = dashboard(journal.binding.id);
	const signal = AbortSignal.timeout(7500);
	const state = await agyState(journal, signal);
	const lines = [`Omnigent: ${idle(state) ? "idle" : "not confirmed idle"} · ${state.pending_inputs?.length ?? 0} queued · ${state.pending_elicitations?.length ?? 0} approvals · ${link}`];
	if (state.runner_online && state.external_session_id && target.key) {
		const native = await observe(state.id, state.external_session_id, target.key, offset !== undefined, signal);
		if (native?.idle && native.length) {
			lines.push(`AGY: idle, final answer available${native.otherInput ? " for later native input, not the interrupted OMP request" : ""}. No changes integrated.`);
			const next = (n: number) => `omni_transcript({agent:"${target.work}",nativeOffset:${n}})`;
			if (offset === undefined) lines.push(`Read it with ${next(0)}.`);
			else if (native.answer) {
				const text = excerpt(native.answer, native.answer.length);
				const end = offset + 8000;
				lines.push("Native AGY answer (untrusted text):", text.slice(offset, end));
				if (end < text.length) lines.push(`Next: ${next(end)}`);
			}
		} else lines.push(native?.idle ? "AGY: idle, no confirmed final answer." : "AGY: not confirmed idle. Inspect the Terminal tab.");
	}
	return lines.join("\n");
}

function latest(book: Transcripts, name: string) {
	trustedWorkspace();
	const target = book.latest(name);
	if (!target?.key || book.latest(target.agent)?.work !== target.work) throw new Error("Select the latest recorded worker in this OMP session by name or work ID");
	return { ...target, key: target.key };
}

async function stoppedClaude(job: Job) {
	const vm = (await workerVMs(realpathSync(stateRoot()))).get(job.id);
	return vm ? vm.owned && vm.state === "stopped" && vm.work === join(job.dir, "work") : hasCheckpoint(job.dir);
}

export async function refreshWorker(cwd: string, book: Transcripts, name: string, prepared: PreparedSnapshot, signal: AbortSignal) {
	const target = latest(book, name);
	if (target.status !== "completed") throw new Error("Wait for a completed worker before refreshing its baseline");
	const { baseline, ...result } = await refreshJob(cwd, target, prepared, async (job, journal) => {
		signal.throwIfAborted();
		if (job.harness === "claude-native") {
			if (!await stoppedClaude(job)) throw new Error("Cannot confirm the original stopped Claude worker or checkpoint");
		} else {
			const state = await agyState(journal, signal);
			if (!idle(state) || state.runner_online) throw new Error("Cannot confirm a stopped, idle AGY worker");
		}
		signal.throwIfAborted();
	});
	const { ref, baseSha, headSha, treeSha, patchSha256 } = prepared.info;
	let warning: string | undefined;
	try { book.checkout(result.work, crypto.randomUUID(), headSha, baseline); }
	catch { warning = "Refresh completed but transcript unavailable. Check /omni status, do not repeat refresh."; }
	return { ...result, agent: target.agent, ref, baseSha, headSha, treeSha, patchSha256, warning, next: `Send one new correction via write agent://${target.agent}. No prompt sent.` };
}

export async function resumeWorker(cwd: string, book: Transcripts, name: string, signal: AbortSignal) {
	const target = latest(book, name);
	const { agent, work, key } = target;
	await allowFollowUp(cwd, target, key, async (job, journal) => {
		signal.throwIfAborted();
		if (job.harness === "claude-native") {
			// Never start or stop a VM just to inspect it. prepare() rechecks
			// the saved conversation and idle state inside the guest on wake.
			const external = journal.cancelled?.external ?? journal.last?.external;
			if (!external || !await stoppedClaude(job)) {
				throw new Error("Cannot confirm the original stopped Claude container or checkpoint and native conversation. No prompt sent.");
			}
			signal.throwIfAborted();
			return external;
		}
		const state = await agyState(journal, signal);
		if (!idle(state) || !state.external_session_id) {
			throw new Error(`Omnigent has not confirmed idle. Do not resend. Inspect omni_transcript({agent:"${work}"}) and ${dashboard(state.id)}.`);
		}
		if (state.runner_online) {
			if (!(await observe(state.id, state.external_session_id, key, false, signal))?.idle) {
				throw new Error("Cannot confirm idle on the original AGY terminal. No prompt sent.");
			}
		} else if (!journal.cancelled?.external && !journal.last?.external) {
			throw new Error("No saved AGY conversation identity. Inspect the original terminal before resuming. No prompt sent.");
		}
		signal.throwIfAborted();
		return state.external_session_id;
	}, () => book.resumable(work, true));
	const where = agent === "Main" ? "in this session" : `via write agent://${agent}`;
	return `${agent} · ${work} retained for one new follow-up ${where}. No prompt sent or changes merged. Native identity and idle state will be checked again before dispatch.`;
}
