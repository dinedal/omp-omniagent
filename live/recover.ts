import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { inGuest, request } from "../src/api";
import { bridge } from "../src/bridge";
import { connectGuest, stopContainer } from "../src/container";
import { control } from "../src/jobs";
import { Worker } from "../src/worker";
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
const sender = process.argv[3];
const sessionId = sender || randomUUID();
const marker = sessionId.slice(0, 8);
const options = { sessionId, cursorRole: "main" as const, reasoning: ThinkingLevel.Low, signal: AbortSignal.timeout(90_000) };
const context = { messages: [{ role: "user" as const, timestamp: 1,
	content: `Check the JavaScript expression '  ${marker}  '.trim().toUpperCase() for this coding test. Report only the resulting string. No tools.` }] };
if (sender) {
	const worker = new Worker(workspace, sessionId, event => {
		if (event === "activity" && worker.journal?.pending) process.exit(0);
	});
	await worker.step(profile, context, options);
	throw new Error("The session never reported an active request");
}
const state = mkdtempSync(join(tmpdir(), "omp-recover-"));
process.env.OMP_OMNIGENT_STATE_DIR = state;
console.log(`Recovery: ${state}`);
const child = Bun.spawn([process.execPath, import.meta.path, target, sessionId], {
	cwd: workspace, env: { ...process.env, OMP_OMNIGENT_STATE_DIR: state }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
});
assert.equal(await child.exited, 0);
const store = new Store(workspace, sessionId);
const receipt = store.load();
assert.ok(receipt?.pending);
const id = receipt.binding.id;
const worker = new Worker(workspace, sessionId, (event, detail) => console.log(event, detail));
try {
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
		const vm = await connectGuest({ id: job, dir: realpathSync(join(state, identity(workspace), job)), repo: { scope: "." } }, relay.url, options.signal);
		try { await vm.start(); await inGuest(vm, messages); }
		finally { relay.close(); vm.close(); await stopContainer(job); }
	}
	await control(workspace, "cleanup", options.signal);
	console.log("PASS lost transport, rejected unrelated work, recovered answer, refused replay; exactly one native prompt");
} finally { await worker.stop(); }
