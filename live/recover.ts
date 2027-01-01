import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { inGuest, request } from "../src/api";
import { bridge } from "../src/bridge";
import { connectGuest, stopContainer } from "../src/container";
import { control } from "../src/jobs";
import { Worker } from "../src/worker";
import { inspectRetained, resumeWorker } from "../src/recovery";
import { Transcripts } from "../src/transcript";
import { catalogFor } from "../src/models";
import { listClaude, listGemini } from "../src/pickers";
import { identity, Store } from "../src/store";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Restart the actual transport after acceptance, without sending a shutdown or a second prompt.
const workspace = realpathSync(join(import.meta.dir, ".."));
const target = process.argv[2] === "haiku" ? "haiku" : "helium";
const profile = (target === "haiku" ? catalogFor([], await listClaude()) : catalogFor(await listGemini(), [])).get(target);
const late = process.argv[3] === "late";
const sender = process.argv[late ? 4 : 3];
const sessionId = sender || randomUUID();
const marker = sessionId.slice(0, 8);
const options = { sessionId, cursorRole: "main" as const, reasoning: ThinkingLevel.Low, signal: AbortSignal.timeout(90_000) };
const context = { messages: [{ role: "user" as const, timestamp: 1,
	content: `Check the JavaScript expression '  ${marker}  '.trim().toUpperCase() for this coding test. Report only the resulting string. No tools.` }] };
if (sender) {
	// A second crash window: AGY has produced its answer but OMP has not
	// committed a receipt yet. The original early disconnect still tests MCP rebinding.
	class CrashOnAnswer extends Transcripts {
		override start(...args: Parameters<Transcripts["start"]>) {
			const record = super.start(...args);
			const save = record.item;
			record.item = item => {
				save(item);
				if (item.role === "assistant" && item.content?.some(b => b.text?.includes(marker.toUpperCase()))) process.exit(0);
			};
			return record;
		}
	}
	const transcripts = new (late ? CrashOnAnswer : Transcripts)(process.env.OMP_OMNIGENT_STATE_DIR!);
	const worker = new Worker(workspace, sessionId, event => {
		if (!late && event === "activity" && worker.journal?.pending) process.exit(0);
	}, { agent: "Reader", transcripts });
	await worker.step(profile, context, options);
	throw new Error("The session never reported an active request");
}
const state = mkdtempSync(join(tmpdir(), "omp-recover-"));
process.env.OMP_OMNIGENT_STATE_DIR = state;
console.log(`Recovery: ${state}`);
const child = Bun.spawn([process.execPath, import.meta.path, target, ...(late ? ["late"] : []), sessionId], {
	cwd: workspace, env: { ...process.env, OMP_OMNIGENT_STATE_DIR: state }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
});
assert.equal(await child.exited, 0);
const store = new Store(workspace, sessionId);
const receipt = store.load();
assert.ok(receipt?.pending);
const id = receipt.binding.id;
const transcripts = new Transcripts(state);
const worker = new Worker(workspace, sessionId, (event, detail) => console.log(event, detail), { agent: "Reader", transcripts });
try {
	if (late && target === "helium") {
		const status = await inspectRetained(workspace, transcripts, "Reader");
		assert.match(status, /AGY: idle, final answer available/);
		const recovered = await inspectRetained(workspace, transcripts, "Reader", 0);
		assert.ok(recovered.includes(marker.toUpperCase()), recovered);
		await assert.rejects(resumeWorker(workspace, transcripts, "Reader", options.signal), /unconfirmed/);
		assert.ok(store.load()?.pending);
		console.log("PASS native AGY answer accessible after OMP stopped, no premature completion or rearm");
	}
	await assert.rejects(worker.step(profile, { messages: [{ role: "user", timestamp: 2, content: "Start unrelated work" }] }, options), /unconfirmed/);
	const answer = await worker.step(profile, context, options);
	assert.ok("text" in answer && answer.text.includes(marker.toUpperCase()));
	assert.ok(!store.load()?.pending);
	assert.equal(store.load()?.last?.key, receipt.pending.key);
	await assert.rejects(worker.step(profile, context, options), /already completed/);
	const messages = async () => {
		const { data } = await (await request(`/sessions/${id}/items?type=message`, options.signal)).json();
		assert.equal(data.filter((m: { role: string }) => m.role === "user").length, 1);
	};
	if (target === "helium") await messages();
	else {
		const job = receipt.work!.id;
		const deny = () => ({ isError: true, content: [] });
		const relay = bridge({ tools: () => [], brief: deny, inbox: deny, send: async () => deny() });
		const vm = await connectGuest({ id: job, dir: realpathSync(join(state, identity(workspace), job)), repo: { scope: "." } }, relay.url, options.signal, false, "resume");
		try { await vm.start(); await inGuest(vm, messages); }
		finally { relay.close(); vm.close(); await stopContainer(job); }
	}
	await control(workspace, "cleanup", options.signal);
	console.log("PASS lost transport, rejected unrelated work, recovered answer, refused replay; exactly one native prompt");
} finally { await worker.stop(); transcripts.close(); }
