import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followUp, Transcripts } from "../src/transcript";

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

test("the roster distinguishes the actual checkout from the requested role, even on a one-event page and after refresh", () => {
	const book = new Transcripts(null);
	const head = "a".repeat(40), ref = "e".repeat(16);
	try {
		const current = book.start("job", "Author", "haiku", claude, "first");
		book.checkout("job", "first", head);
		current.observed("Claude");
		current.finish("completed");
		expect(book.view({ agent: "Author", limit: 1 })).toContain(`Unpinned HEAD: ${head}`);
		book.checkout("job", "refresh", "b".repeat(40), `headSha=${"b".repeat(40)} · ref=${ref}`);
		const roster = book.view({});
		expect(roster).toContain(`pinned @${ref} · head=${"b".repeat(12)}`);
		expect(roster).not.toContain("Unpinned HEAD");
		expect(book.latest("Author")?.key).toBe("first");
	} finally { book.close(); }
});

test("a brief receipt survives a missing native feed and the approval link disappears when review ends", () => {
	const book = new Transcripts(null);
	const link = `http://127.0.0.1:6767/c/${"a".repeat(32)}`;
	try {
		const task = book.start("job", "Writer", "helium", agy, "task");
		task.brief();
		task.brief();
		task.approval(true, link, "4 .git metadata reads");
		expect(book.view({})).toContain(`approval required: ${link} · 4 .git metadata reads`);
		expect(followUp(book.latest("Writer")!)).toContain("cannot approve");
		task.approval(false, link);
		expect(followUp(book.latest("Writer")!)).toBeUndefined();
		expect(book.view({})).toContain("Writer · running");
		task.finish("unconfirmed");
		expect(followUp(book.latest("Writer")!)).toContain("Do not resend");
		const history = book.view({ agent: "job" });
		expect(history).toContain("Writer · unconfirmed");
		expect(history).not.toContain(link);
		expect(history.match(/omp__brief/g)).toHaveLength(1);
	} finally { book.close(); }
});

test("a failed follow-up supersedes completed status without claiming dispatch or erasing the previous answer", () => {
	const book = new Transcripts(null);
	try {
		const first = book.start("job", "Reader", "haiku", claude, "first");
		first.item({ type: "message", id: "reply", role: "assistant", content: [{ type: "output_text", text: "previous answer" }] });
		first.finish("completed");
		const follow = book.start("job", "Reader", "haiku", undefined, "follow");
		expect(book.latest("Reader")).toMatchObject({ key: "follow", status: "starting" });
		follow.finish("interrupted");
		expect(book.latest("job")?.status).toBe("interrupted");
		expect(book.view({ agent: "job" })).toMatch(/previous answer[\s\S]*no prompt sent/);
		const fresh = book.start("job", "Reader", "haiku", undefined, "new");
		fresh.dispatched(claude);
		expect(book.latest("job")).toMatchObject({ key: "new", status: "running", native: "claude-haiku-5-5 · low" });
		expect(book.view({ agent: "Reader", limit: 1 })).not.toContain("no prompt sent");
	} finally { book.close(); }
});

test("after restart use the newest interrupted turn, not another checkout or the last successful assignment", () => {
	const dir = temp();
	const book = new Transcripts(dir);
	book.start("1".repeat(16), "Writer", "helium", agy, "first").finish("completed");
	const work = "a".repeat(16);
	book.start(work, "Writer", "helium", agy, "second").finish("completed");
	book.start(work, "Writer", "helium", agy, "third").finish("interrupted");
	book.close();
	const saved = new Transcripts(dir);
	try {
		const run = saved.latest("writer")!;
		expect(run).toMatchObject({ agent: "Writer", work, key: "third", status: "interrupted" });
		expect(followUp(run)).toContain(`omni_resume({agent:"${work}"})`);
		expect(saved.latest("1".repeat(16))?.status).toBe("completed");
		saved.resumable(work, true);
		expect(followUp(saved.latest("Writer")!)).toBeUndefined();
		saved.resumable(work, false);
		expect(followUp(saved.latest("Writer")!)).toContain("omni_resume");
	} finally { saved.close(); }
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
