import assert from "node:assert/strict";
import { join } from "node:path";
import { dir, env, flags, root, trace } from "./omp";
const target = process.argv[2] === "agy" ? "helium" : "haiku";

const schema = { type: "object", additionalProperties: false, required: ["package", "version"], properties: {
	package: { type: "string" }, version: { type: "string" },
} };
console.log(`Live structured: ${dir}`);
const proc = Bun.spawn(["omp", ...flags, "--model", `omnigent/${target}`, "--tools", "read,yield", "--output-schema", JSON.stringify(schema),
	"-p", "Verify package metadata. Read package.json using your native file viewer. Call omp__yield once with data containing package (the npm name) and version. Stop after that tool succeeds."],
	{ cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
assert.equal(code, 0, stderr.slice(-1000));
const manifest = await Bun.file(join(root, "package.json")).json();
assert.deepEqual(JSON.parse(stdout), { package: manifest.name, version: manifest.version });
const history = trace();
assert.deepEqual(history.filter(row => row.event === "tool").map(row => row.detail), ["yield"]);
const link = history.find(r => r.event === "session")!.detail;
assert.ok(!history.some(r => r.event === "retained"));
assert.ok(history.some(r => r.event === "completed"), "Structured output returned before native completion");
console.log(`PASS strict OMP JSON validation and completed native turn · ${link}`);
