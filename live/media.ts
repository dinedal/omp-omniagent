import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { join } from "node:path";
import { unlinkSync } from "node:fs";
import { dir, run, trace } from "./omp";

const model = process.argv[2] === "agy" ? "helium" : process.argv[2];
if (model !== "haiku" && model !== "helium") throw new Error("Specify haiku or agy");
const colors = ["red", "blue", "yellow", "black", "white", "green"];
const pick = () => colors.splice(randomInt(colors.length), 1)[0];
const left = pick(), right = pick(), file = join(dir, "fixture.png");
console.log(`Live ${model} image: ${dir}`);
const gen = Bun.spawnSync(["magick", "-size", "160x160", `xc:${left}`, `xc:${right}`, "+append", "-strip", `png24:${file}`]);
assert.equal(gen.exitCode, 0, gen.stderr.toString());
try {
	const { text } = await run(randomUUID(), `omnigent/${model}`, "Inspect the attached two-panel UI test swatch using your built-in image-reading tool on the attachment from omp__brief. No shell, desktop application or external viewer. No other files. Report only the left and right color names in order (choose from red, blue, green, yellow, black, white). If blocked, report that.", ["--tools", "read", `@${file}`]);
	const rows = trace();
	assert.match(text, new RegExp(`\\b${left}\\b[\\s\\S]*\\b${right}\\b`, "i"));
	assert.ok(rows.some(row => row.event === "completed"));
	console.log(`PASS ${model} read the two image colors in order: ${left}, ${right} · ${rows.find(r => r.event === "session")?.detail}`);
} finally { unlinkSync(file); }
