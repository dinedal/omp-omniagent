import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { hostname } from "node:os";
import { api, dashboard, localHost, request, snapshot } from "../src/api";
import { quota } from "../src/quota";

const signal = new AbortController().signal;
const fetchSpy = spyOn(globalThis, "fetch");
afterEach(() => { fetchSpy.mockClear(); });
afterAll(() => fetchSpy.mockRestore());

test("untrusted projects cannot start a native host or probe the project with agy", async () => {
	const previous = process.env.OMP_UNTRUSTED_PROJECT;
	process.env.OMP_UNTRUSTED_PROJECT = "1";
	try {
		await expect(localHost(signal)).rejects.toThrow("trusted OMP workspace");
		expect(await quota(signal)).toEqual({ windows: [], reason: "agy usage disabled in untrusted projects" });
		expect(fetchSpy).not.toHaveBeenCalled();
	} finally {
		if (previous === undefined) delete process.env.OMP_UNTRUSTED_PROJECT;
		else process.env.OMP_UNTRUSTED_PROJECT = previous;
	}
});

test("require exactly one online local runner, never another connected host", async () => {
	const host = { host_id: "local", name: hostname(), status: "online" };
	const others = [{ ...host, name: "remote.invalid" }, { ...host, status: "offline" }];
	for (const hosts of [others, [host, host], [...others, host]]) {
		fetchSpy.mockResolvedValueOnce(Response.json({ hosts }));
		if (hosts.length === 3) expect(await localHost(signal)).toBe("local");
		else await expect(localHost(signal)).rejects.toThrow("one online");
	}
});

test("never follow redirects or include server-echoed MCP URLs in user errors", async () => {
	const url = "http://127.0.0.1:9000/sensitive-capability";
	fetchSpy.mockResolvedValueOnce(Response.json({ error: { code: "invalid_input", message: url } }, { status: 400 }));
	await expect(request("/sessions", signal, { redirect: "follow" })).rejects.toThrow(/^Omnigent returned HTTP 400 \(invalid_input\)$/);
	expect(fetchSpy.mock.calls[0]).toEqual([`${api}/sessions`, { signal, redirect: "error" }]);
});

test("refuse an unrelated session snapshot and encode session links", async () => {
	fetchSpy.mockResolvedValueOnce(Response.json({ id: "foreign" }));
	await expect(snapshot("abc", signal)).rejects.toThrow("wrong session");
	expect(dashboard("name/part")).toBe("http://127.0.0.1:6767/c/name%2Fpart");
});
