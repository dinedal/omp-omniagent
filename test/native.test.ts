import { expect, spyOn, test } from "bun:test";
import { inGuest, type Snapshot } from "../src/api";
import { archiveSummary, launch, prepare as prepareNative, type Binding } from "../src/native";

const binding: Binding = {
	id: "a".repeat(32), host: "local", route: { harness: "claude-native", model: "claude-haiku-5-5", effort: "low" },
	workspace: "/work", url: "http://127.0.0.1:9000/session",
};
const state: Snapshot = {
	id: binding.id, host_id: binding.host, harness: binding.route.harness, workspace: binding.workspace,
	model_override: binding.route.model, reasoning_effort: "low", status: "idle", archived: false,
	runner_online: true, terminal_pending: false, external_session_id: "native-session",
};
const route = { ...binding.route, model: "claude-sonnet-5-6" };
const vm = { port: 43210, hostname: "test-guest", workspace: "/work", ended: new AbortController().signal };
const prepare = (...args: Parameters<typeof prepareNative>) => inGuest(vm, () => prepareNative(...args));

test("Claude cannot launch or resume on the Mac or in a different guest directory", async () => {
	const signal = AbortSignal.timeout(1000);
	const fetcher = spyOn(globalThis, "fetch");
	try {
		await expect(launch(binding, signal)).rejects.toThrow("Apple Container");
		await expect(prepareNative(binding, route, signal)).rejects.toThrow("Apple Container");
		await expect(inGuest(vm, () => launch({ ...binding, workspace: "/other" }, signal))).rejects.toThrow("Apple Container");
		await expect(inGuest(vm, () => launch({ ...binding, route: { harness: "antigravity-native", model: "test" } }, signal))).rejects.toThrow("Mac checkout");
		expect(fetcher).not.toHaveBeenCalled();
	} finally { fetcher.mockRestore(); }
});

test("a busy, archived, mismatched or non-resumable native conversation must never be stopped", async () => {
	const fetcher = spyOn(globalThis, "fetch");
	try {
		for (const patch of [
			{ status: "running" }, { pending_elicitations: [1] }, { pending_inputs: [1] }, { blocked_on: "approval" },
			{ host_id: "other" }, { harness: "antigravity-native" }, { workspace: "/another" }, { archived: true },
			{ external_session_id: null }, { background_work_running: true }, { background_task_count: 1 },
			{ active_response_id: "other" }, { terminal_pending: true }, { status: "unknown" },
		]) {
			fetcher.mockClear();
			fetcher.mockResolvedValueOnce(Response.json({ ...state, ...patch }));
			await expect(prepare(binding, route, AbortSignal.timeout(1000))).rejects.toThrow();
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(fetcher.mock.calls[0][1]?.method).toBeUndefined();
		}
	} finally { fetcher.mockRestore(); }
});

test("AGY resume cannot replace a saved plan or an operator's custom launch flags with auto", async () => {
	const agy = { ...binding, route: { harness: "antigravity-native", model: "gemini-helium-low" } } as const;
	const fetcher = spyOn(globalThis, "fetch");
	try {
		for (const args of [["--settings", '{"trustedWorkspaces":["/work"]}', "--mode", "plan"],
			["--settings", '{"trustedWorkspaces":["/work"]}', "--mode", "accept-edits", "--sandbox"]]) {
			fetcher.mockClear();
			fetcher.mockResolvedValueOnce(Response.json({ ...state, harness: agy.route.harness, model_override: agy.route.model,
				reasoning_effort: null, terminal_launch_args: args }));
			await expect(prepareNative(agy, agy.route, AbortSignal.timeout(1000))).rejects.toThrow("saved AGY launch settings");
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	} finally { fetcher.mockRestore(); }
});

test("summary cleanup leaves changed or busy runners alone, and never deletes a worktree", async () => {
	const fetcher = spyOn(globalThis, "fetch");
	try {
		for (const patch of [{ external_session_id: "other" }, { status: "running" }, { pending_inputs: [1] },
			{ pending_elicitations: [1] }, { background_task_count: 1 }]) {
			fetcher.mockClear();
			fetcher.mockResolvedValueOnce(Response.json({ ...state, ...patch }));
			await expect(archiveSummary(binding, "native-session")).rejects.toThrow();
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
		fetcher.mockClear();
		fetcher.mockResolvedValueOnce(Response.json(state)).mockResolvedValueOnce(Response.json({ archived: true }));
		await archiveSummary(binding, "native-session");
		expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ archived: true, delete_worktree: false });
	} finally { fetcher.mockRestore(); }
});

test("a previous owner losing its native identity cannot submit more work, even on the same model", async () => {
	const fetcher = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(state));
	try {
		await expect(prepare(binding, binding.route, AbortSignal.timeout(1000), "different-client")).rejects.toThrow("conversation changed");
		expect(fetcher).toHaveBeenCalledTimes(1);
	} finally { fetcher.mockRestore(); }
});

test("switch without global slash commands, and reject a runner that started a different conversation", async () => {
	const fetcher = spyOn(globalThis, "fetch");
	for (const value of [state, { queued: false }, { ...state, runner_online: false }, {}, { queued: false },
		{ ...state, model_override: route.model, external_session_id: "unexpected" }]) {
		fetcher.mockResolvedValueOnce(Response.json(value));
	}
	try {
		await expect(prepare(binding, route, AbortSignal.timeout(1000))).rejects.toThrow("conversation changed");
		expect(fetcher.mock.calls.flatMap(([, init]) => init?.body ? [JSON.parse(String(init.body))] : [])).toEqual([
			{ type: "stop_session", data: {} },
			{ silent: true, model_override: route.model, reasoning_effort: "low" },
			{ type: "retry_session", data: {} },
		]);
	} finally { fetcher.mockRestore(); }
});
