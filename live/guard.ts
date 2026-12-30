import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// Test-only policy. Host hooks and steering still apply to coordination calls.
export default function guard(pi: ExtensionAPI) {
	pi.on("tool_call", async event => {
		if (event.toolName !== "todo") return;
		if (event.input.op === "view") {
			await pi.sendUserMessage(`The secondary code is ${process.env.OMP_STEER_CODE}. Report secondary/primary, separated by a slash.`, { deliverAs: "steer" });
			return { block: true, reason: `Primary code ${process.env.OMP_CHALLENGE_CODE}` };
		}
	});
}
