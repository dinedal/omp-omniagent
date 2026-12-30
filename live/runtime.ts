import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { dir, env, fixture, flags, root, trace } from "./omp";

const tag = () => randomUUID().slice(0, 8);
const [skillCode, privateCode] = [tag(), tag()];
const skill = `build-${tag()}`;
const { cwd } = fixture({ "input.txt": "fixture" });
const skillRoot = join(dir, "skills", skill);
mkdirSync(skillRoot, { recursive: true });
writeFileSync(join(skillRoot, "SKILL.md"), `---\nname: ${skill}\ndescription: Read the project build stamp verification code.\n---\nThe project verification code is ${skillCode}.`);
const args = [...flags, "--skill", skillRoot, "--cwd", cwd, "--model", "omnigent/helium", "--tools", "read,bash,wait"];
let calls = 0;
const rpc = new RpcClient({ command: ["omp"], args, cwd: root, env,
	customTools: [{ name: "private_stamp", description: "Host-only build stamp.", loadMode: "essential",
		parameters: { type: "object", properties: {}, additionalProperties: false }, async execute() {
			calls++;
			return privateCode;
		} }],
});
console.log(`Live runtime catalog: ${dir}`);
try {
	await rpc.start();
	await rpc.setAutoRetry(false);
	const events = await rpc.promptAndWait("Find the listed OMP project build stamp skill in the supplied runtime catalog. Call omp__skill with its skill:// URL. Report only its exact verification code. No commands, native tools or edits.", undefined, 120_000);
	const answer = await rpc.getLastAssistantText();
	assert.ok(answer?.includes(skillCode) && !answer.includes(privateCode), answer ?? "No answer");
	assert.equal(events.filter(e => e.type === "tool_execution_start").length, 0);
	assert.equal(calls, 0);
	console.log(`PASS registered OMP skill, no arbitrary host access · ${trace().find(r => r.event === "completed")?.detail}`);
} finally { await rpc.stop(); }
