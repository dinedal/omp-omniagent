import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message, ToolCall } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { streamStep } from "../src/steps";
import { identity, stateRoot } from "../src/store";
import { stopContainer, workerVMs } from "../src/container";

const call = (name: string, args: Record<string, unknown> = {}): ToolCall =>
	({ type: "toolCall", name, id: randomUUID(), arguments: args });
const shell = (action: string) => call("bash", { i: "Managing integration target", command: `omni_target --action ${action}` });
const text = (m: Message) => typeof m.content === "string" ? m.content : m.content.map(b => b.type === "text" ? b.text : "").join("\n");

// An actual user-invoked skill with a deterministic coordinator, not a second
// copy of the plugin's target/patch handling. Both workers use the real CLIs.
export default function farm(pi: ExtensionAPI) {
	pi.registerProvider("coord", {
		api: "coord-workflow", baseUrl: "http://127.0.0.1", apiKey: "local-workflow",
		models: [{ id: "farm", name: "Local farm protocol", reasoning: false, input: ["text"], contextWindow: 128000,
			maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model, context, options = {}) {
			return streamStep(model, options.signal, async () => {
				if (options.oneOff || !context.tools?.some(t => t.name === "task")) return { text: "Farm conflict check" };
				const prompt = context.messages.filter(m => m.role === "user").map(text).join("\n");
				const request = prompt.match(/Reconcile fixture ([a-f0-9]{8}) ([a-f0-9]{8})/);
				assert.ok(request && prompt.includes("delivery=commit"), "Missing farm arguments");
				const [, local, incoming] = request;
				const history = context.messages.filter(m => m.role === "toolResult");
				const shortcut = prompt.includes("skill://farm") && !prompt.includes("omni_target --action create");
				if (shortcut && !history.length) return call("read", { i: "Reading farm workflow", path: "skill://farm" });
				const skill = shortcut ? text(history[0]) : prompt;
				assert.ok(skill.includes("omni_target --action create") && skill.includes("Omni-Resolve:") &&
					skill.includes("omni_target --action clear"), "The current farm skill did not expand");
				const results = shortcut ? history.slice(1) : history;
				const last = results.at(-1);
				if (!last) return shell("create");
				const output = text(last);
				if (last.isError || last.toolName === "wait" && /— (failed|cancelled)/.test(output)) throw new Error(`${last.toolName}: ${output}`);
				const target = JSON.parse(text(results[0]).split("\n")[0]);
				assert.ok(target.active && target.path.startsWith(`${realpathSync(stateRoot())}/omp-farm.`), "Expected a disposable integration checkout");
				const file = join(target.path, "choice.txt");
				const task = (name: string, agent: string, task: string) => call("task", {
					context: "Use only native file readers and editors. No shell, git, delegation or other edits. End the file with a newline. Report only its filename.",
					tasks: [{ name, agent, task, solutionSpace: "Only choice.txt." }],
				});
				if (results.length === 1) return task("Writer", "omni-haiku:low", `Replace the contents of choice.txt with one line containing only ${incoming}.`);
				if (last.toolName === "write") return call("wait");
				if (last.toolName === "task") {
					assert.match(output, /Integration target/);
					// Simulate an independent edit after dispatch froze the author's input.
					if (results.length === 2) writeFileSync(file, `${local}\n`);
					return call("wait");
				}
				if (last.toolName === "wait") {
					if (/## Still Running|No reply within/.test(output)) return call("wait");
					if (results.filter(r => r.toolName === "task").length === 1) {
						assert.equal(readFileSync(file, "utf8"), `${local}\n`);
						const id = output.match(/Omni-Resolve: ([a-f0-9]{16})/)?.[1];
						assert.ok(id, `No conflict receipt from wait: ${output}`);
						return task("Resolver", "omni-helium:low", `Omni-Resolve: ${id}\nRead choice.txt and .omni-conflicts/${id}.patch. Rewrite choice.txt as exactly 18 bytes: the current 8-character token, LF, the proposed 8-character token from the added line of that diff (without its + sign), LF. No blank line. Leave the patch untouched.`);
					}
					assert.match(output, /Applied to integration target/);
					const merged = readFileSync(file, "utf8");
					if (merged === `${local}\n${incoming}\n\n` && !results.some(r => r.toolName === "write")) {
						return call("write", { path: "agent://Resolver", content: "Review: choice.txt contains a third empty line. Remove that line only. The result must contain exactly 18 bytes including two LF characters. Use your native editor." });
					}
					assert.equal(merged, `${local}\n${incoming}\n`);
					assert.ok(!existsSync(join(target.path, ".omni-conflicts")));
					return call("eval", { language: "py", title: "Committing the reviewed candidate", code: [
						`d = await commit.draft(repo=${JSON.stringify(target.path)}, silent=True)`,
						'await d.take("choice.txt", silent=True)', 'await d.only("choice.txt", silent=True)',
						'published = await d.commit("Reconcile both lines")', 'print(published["sha"])',
					].join("\n") });
				}
				if (last.toolName === "eval") {
					assert.match(output, /[a-f0-9]{40}/);
					return shell("clear");
				}
				const closed = JSON.parse(output.split("\n")[0]);
				assert.equal(closed.active, false);
				assert.deepEqual(closed.workers.map((w: {state: string}) => w.state).sort(), ["integrated", "resolved"]);
				return { text: target.path };
			});
		},
	});
}

if (import.meta.main) {
	const { dir, env, fixture, flags, run, trace } = await import("./omp");
	const { cwd, git } = fixture({ "choice.txt": "initial\n" });
	const state = realpathSync(stateRoot());
	assert.equal(state, join(cwd, "..", "bindings"));
	const childEnv: NodeJS.ProcessEnv = env;
	childEnv.TMPDIR = state;
	flags.splice(flags.indexOf("--no-skills"), 1, "--skills", "farm");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	const base = git("rev-parse", "HEAD");
	const local = randomUUID().slice(0, 8), incoming = randomUUID().slice(0, 8);
	const command = Bun.argv.includes("--short") ? "/farm" : "/skill:farm";
	console.log(`Live ${command} · ${dir}`);
	try {
		const { text: path } = await run(randomUUID(), "coord/farm",
			`${command} Reconcile fixture ${local} ${incoming} worker=omni-haiku:low resolver=omni-helium:low delivery=commit`,
			["-e", import.meta.path, "--models", "coord/farm,omnigent/haiku:low,omnigent/helium:low"], cwd);
		assert.equal(git("rev-parse", "HEAD"), base);
		assert.equal(git("status", "--porcelain"), "");
		assert.equal(git("-C", path, "rev-parse", "HEAD^"), base);
		assert.equal(git("-C", path, "show", "HEAD:choice.txt"), `${local}\n${incoming}`);
		assert.equal(git("-C", path, "status", "--porcelain"), "");
		const sessions = trace().filter(e => e.event === "session");
		assert.equal(new Set(sessions.map(e => e.session)).size, 2);
		assert.equal(new Set(sessions.map(e => new URL(e.detail).pathname)).size, 2);
		console.log("PASS farm skill expansion, held conflict, isolated resolver evidence, reviewed candidate-only commit and empty source diff");
	} finally {
		for (const vm of (await workerVMs(state)).values()) {
			assert.ok(vm.owned && vm.project === identity(cwd));
			await stopContainer(vm.id, true, vm);
		}
		rmSync(dir, { recursive: true, force: true });
	}
}
