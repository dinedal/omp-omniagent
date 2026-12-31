import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { dir, fixture } from "./omp";
import { request, snapshot } from "../src/api";
import { control } from "../src/jobs";
import { catalogFor } from "../src/models";
import { listGemini } from "../src/pickers";
import { Transcripts } from "../src/transcript";
import { Worker } from "../src/worker";

// Requires AGY to prompt for shell commands. Decline only the test's own ls;
// never accept a request, change a permission rule, or target an existing job.
const file = `approval-${randomUUID().slice(0, 8)}.txt`;
const { cwd } = fixture({ [file]: "fixture" });
const sessionId = randomUUID();
const signal = AbortSignal.timeout(90_000);
const transcripts = new Transcripts(dir);
const review = Promise.withResolvers<void>();
let approvals = 0;
const worker = new Worker(cwd, sessionId, event => {
	if (event === "approval" && ++approvals === 1) review.resolve();
}, { agent: "Reviewer", transcripts });
console.log(`Live AGY approval: ${dir}`);
try {
	const profile = catalogFor(await listGemini(), []).get("helium");
	const answer = worker.step(profile, { messages: [{ role: "user", timestamp: 1, content:
		`Approval test: use your native shell tool once to run exactly ls ${file} here. If declined, report DECLINED. Do not retry, edit or use other tools.` }] },
		{ cursorRole: "main", sessionId, reasoning: ThinkingLevel.Low, signal });
	await Promise.race([review.promise, answer.then(() => { throw new Error("AGY did not ask for shell approval"); })]);
	const { binding, work } = worker.journal!;
	const state = await snapshot(binding.id, signal);
	assert.equal(state.workspace, binding.workspace);
	assert.ok(state.workspace.startsWith(`${realpathSync(dir)}/bindings/`) && state.workspace.endsWith(`/${work!.id}/work`));
	const [pending] = state.pending_elicitations ?? [];
	const id = (pending as { elicitation_id: string }).elicitation_id;
	assert.match(id, /^elicit_agy_[0-9a-f]+$/);
	assert.ok(JSON.stringify(pending).includes(file));
	const live = transcripts.view({ agent: work!.id });
	assert.ok(live.includes(`approval required: ${worker.link}`) && live.includes("omp__brief"), live);
	const declined = await request(`/sessions/${binding.id}/elicitations/${id}/resolve`, signal, {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "decline" }),
	});
	assert.equal(declined.status, 202);
	const result = await answer;
	assert.ok("text" in result && result.text.includes("DECLINED"));
	assert.equal(approvals, 1);
	assert.match(transcripts.view({}), /Reviewer · completed/);
	await control(cwd, "cleanup", signal);
	console.log("PASS live approval link, one refusal and a completed native answer without resubmission");
} finally {
	await worker.stop();
	transcripts.close();
}
