import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transcripts } from "../src/transcript";

const dirs: string[] = [];
function temp() {
	const dir = mkdtempSync(join(tmpdir(), "omp-transcript-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const claude = { harness: "claude-native", model: "claude-haiku-5-5", effort: "low" } as const;
const agy = { harness: "antigravity-native", model: "gemini-helium-low" } as const;

test("a running job is readable from a second reader; completed history survives reopening without live agents", () => {
	const dir = temp();
	const worker = new Transcripts(dir);
	const task = worker.start("a".repeat(16), "Writer", "haiku", claude, "task");
	const call = { id: "c1", type: "function_call", name: "Bash", arguments: '{"command":"bun test math"}', call_id: "id" };
	task.item(call);
	const live = new Transcripts(dir);
	try {
		expect(live.view({})).toContain("Writer · running · omni-haiku");
		expect(live.view({ agent: "writer" })).toContain("bun test math");
		const status = live.view({ agent: "Writer" }, undefined, () => "omni-sonnet:medium");
		expect(status).toContain("active: claude-haiku-5-5 · low");
		expect(status).toContain("selected: omni-sonnet:medium (next turn)");
		expect(new Transcripts(temp()).view({})).not.toContain("Writer");
		task.item({ id: "c2", type: "function_call_output", call_id: "id", output: "12 passes" });
		task.item(call);
		task.item({ id: "answer", type: "message", role: "assistant", content: [{ type: "output_text", text: "All checks passed" }] });
		task.finish("completed");
	} finally { live.close(); worker.close(); }
	const history = new Transcripts(dir);
	try {
		const page = history.view({ agent: "Writer", limit: 2 });
		expect(page).toContain("completed");
		expect(page).toContain("12 passes");
		expect(page).toContain("All checks passed");
		const before = Number(page.match(/Earlier: before=(\d+)/)?.[1]);
		const earlier = history.view({ agent: "Writer", before });
		expect(earlier.match(/bun test math/g)).toHaveLength(1);
		expect(earlier).not.toContain("12 passes");
		const follow = history.start("b".repeat(16), "Writer", "helium", agy, "next");
		follow.item({ id: "c1", type: "function_call", name: "view_file", arguments: '{"AbsolutePath":"private/a.ts"}' });
		follow.finish("failed");
		expect(history.view({ agent: "Writer" })).toContain("private/a.ts");
		expect(history.view({ agent: "a".repeat(16) })).not.toContain("private/a.ts");
		expect(() => history.view({ agent: "../other" })).toThrow(/No such worker/);
		expect(history.view({ agent: "Older" }, new Map([["Older", "omni-claude"]]))).toContain("history://Older?detail=full");
	} finally { history.close(); }
});

test("a brief receipt survives a missing native feed and the approval link disappears when review ends", () => {
	const book = new Transcripts(null);
	const link = `http://127.0.0.1:6767/c/${"a".repeat(32)}`;
	try {
		const task = book.start("job", "Writer", "helium", agy, "task");
		task.brief();
		task.brief();
		task.approval(true, link);
		expect(book.view({})).toContain(`approval required: ${link}`);
		task.approval(false, link);
		expect(book.view({})).toContain("Writer · running");
		task.finish("unconfirmed");
		const history = book.view({ agent: "job" });
		expect(history).toContain("Writer · unconfirmed");
		expect(history).not.toContain(link);
		expect(history.match(/omp__brief/g)).toHaveLength(1);
	} finally { book.close(); }
});

test("hidden blocks, instructions, file contents, capabilities and recognized secrets never enter the activity view", () => {
	const book = new Transcripts(null);
	try {
		const task = book.start("job", "Reviewer", "helium", agy, "task");
		const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "private-body" }] };
		task.item({ ...message, id: "meta", is_meta: true });
		task.item({ ...message, id: "prompt", role: "user" });
		task.item({ ...message, id: "hidden", type: "reasoning" });
		task.item({ id: "visible", type: "message", role: "assistant", content: [
			{ type: "thinking", text: "private-body" }, { type: "output_text", text: "redacting a file" },
		] });
		for (const name of ["mcp__omnigent__omp__brief", "Read", "Write"]) {
			task.item({ id: name, type: "function_call", name, arguments: '{"file_path":"a.ts","content":"private-body"}', call_id: name });
			task.item({ id: `out-${name}`, type: "function_call_output", call_id: name, output: "private-body" });
		}
		task.item({ id: "shell", type: "function_call", name: "run_command", arguments: '{"CommandLine":"curl http://127.0.0.1:1234/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}', call_id: "shell" });
		task.item({ id: "out", type: "function_call_output", call_id: "shell", output: "API_TOKEN=private-body" });
		const view = book.view({ agent: "Reviewer" });
		expect(view).toContain("redacting a file");
		expect(view).toContain("a.ts");
		expect(view).not.toMatch(/private-body|127\.0\.0\.1/);
		expect(view).toContain("sensitive content omitted");
	} finally { book.close(); }
});

test("refuse symlinked archive folders instead of following them outside the owning session", () => {
	const dir = temp();
	symlinkSync(temp(), join(dir, ".omnigent"));
	expect(() => new Transcripts(dir).start("job", "A", "haiku", claude, "task")).toThrow(/Unsafe/);
});
