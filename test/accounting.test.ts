import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Media } from "../src/media";
import { recordLimits, claudeQuota } from "../src/quota";

test("only matching statusLine contributes limits; a partial report never becomes full availability", async () => {
	const root = mkdtempSync(join(tmpdir(), "accounting-"));
	const original = { ...process.env };
	try {
		process.env.OMP_OMNIGENT_STATE_DIR = join(root, "private");
		delete process.env.OMP_OMNIGENT_CLAUDE_STATUS_PATH;
		const data = { session_id: "wanted", effort: { level: "low" }, workspace: "not cached", rate_limits: { seven_day: { used_percentage: 34 } } };
		expect(recordLimits(data, "other")).toBeUndefined();
		expect((await claudeQuota()).windows).toEqual([]);
		expect(recordLimits(data, "wanted")).toBe("low");
		const report = await claudeQuota();
		expect(report.available).toBeUndefined();
		expect(report.windows).toEqual([{ name: "weekly", remaining: 0.66 }]);
		expect(readFileSync(join(root, "private/claude-limits"), "utf8")).not.toContain("not cached");
		data.rate_limits.seven_day.used_percentage = 100;
		recordLimits(data, "wanted");
		expect((await claudeQuota()).available).toBeFalse();
	} finally {
		for (const key of ["OMP_OMNIGENT_STATE_DIR", "OMP_OMNIGENT_CLAUDE_STATUS_PATH"]) {
			if (original[key] === undefined) delete process.env[key];
			else process.env[key] = original[key];
		}
		rmSync(root, { recursive: true });
	}
});

test("Claude receives only an attachment mount path and files expire with the turn", () => {
	const root = mkdtempSync(join(tmpdir(), "attachments-"));
	const media = new Media(root);
	try {
		const { content: [block] } = media.relay({ isError: false, content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });
		if (block.type !== "text") throw new Error("Expected a guest path");
		const file = JSON.parse(block.text.match(/".+\.png"/)![0]);
		expect(file).toMatch(/^\/attachments\/omp-media-[^/]+\/1.png$/);
		expect(block.text).not.toContain(root);
		const host = file.replace(/^\/attachments/, root);
		expect(readFileSync(host).toString("base64")).toBe("iVBORw0KGgo=");
		media.close();
		expect(existsSync(host)).toBeFalse();
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("mixed text and media survive a text-only proxy and the file expires with the turn", () => {
	const media = new Media();
	const { content } = media.relay({ isError: false, content: [
		{ type: "text", text: "Inspect the logo" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
	] });
	const text = content.map(block => block.type === "text" ? block.text : "").join("\n");
	const file = JSON.parse(text.match(/".+\.png"/)![0]);
	try {
		expect(text).toContain("Inspect the logo");
		expect(readFileSync(file).toString("base64")).toBe("iVBORw0KGgo=");
		expect(statSync(file).mode & 0o777).toBe(0o600);
	} finally { media.close(); }
	expect(existsSync(file)).toBeFalse();
});
