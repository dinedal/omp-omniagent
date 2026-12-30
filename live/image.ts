import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridge } from "../src/bridge";
import { baseImage, connectGuest, guest, stopContainer, verifyInContainer, workerVMs } from "../src/container";
import { manageImage, projectImage } from "../src/images";
import { repository } from "../src/checkout";
import { beginJob, finishJob } from "../src/jobs";
import { project, read, stateRoot } from "../src/store";
import { dir, fixture, root, run } from "./omp";

const signal = AbortSignal.timeout(240_000);
const locked = process.argv[2] === "locked";
const dependencies = { "is-number": "7.0.0" };
const integrity = "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==";
const probe = `python -c 'import humanize; assert humanize.intcomma(12345)=="12,345"' && node -e 'if (!require("is-number")(42)) process.exit(1)'`;
const checker = `${probe} && test ! -e /workspace/node_modules && test ! -e /workspace/.venv && test ! -e /opt/omp/project/worker-only && test ! -e /run/omni.pub && grep -qx prepared result`;
const files: Record<string, string> = {
	"package.json": JSON.stringify({ name: "image-fixture", version: "1.0.0", scripts: { test: checker }, dependencies }),
	"source-only": "not a build input", ".gitignore": ".env\n", "result": "before\n",
};
if (locked) {
	files["bun.lock"] = JSON.stringify({ lockfileVersion: 1, configVersion: 1, workspaces: { "": { name: "image-fixture", dependencies } },
		packages: { "is-number": ["is-number@7.0.0", "", {}, integrity] } });
	files["pyproject.toml"] = '[project]\nname="image-fixture"\nversion="1.0.0"\nrequires-python=">=3.12"\ndependencies=["humanize==4.12.1"]\n';
	files["uv.lock"] = `version = 1
revision = 3
requires-python = ">=3.12"

[[package]]
name = "humanize"
version = "4.12.1"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/32/30/5ef5994b090398f9284d2662f56853e5183ae2cb5d8e3db67e4f4cfea407/humanize-4.12.1-py3-none-any.whl", hash = "sha256:86014ca5c52675dffa1d404491952f1f5bf03b07c175a51891a343daebf01fea", size = 127409 }]

[[package]]
name = "image-fixture"
version = "1.0.0"
source = { virtual = "." }
dependencies = [{ name = "humanize" }]

[package.metadata]
requires-dist = [{ name = "humanize", specifier = "==4.12.1" }]
`;
} else {
	files["requirements.txt"] = "humanize==4.12.1\n";
	files["package-lock.json"] = JSON.stringify({ name: "image-fixture", lockfileVersion: 3, packages: {
		"": { name: "image-fixture", version: "1.0.0", dependencies },
		"node_modules/is-number": { version: "7.0.0", resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz", integrity },
	} });
}
const { cwd, git } = fixture(files);
const state = realpathSync(stateRoot());
assert.equal(state, join(cwd, "..", "bindings"));
const config = join(project(cwd), "image.json");
const built = new Set<string>();
const remember = () => {
	const record = read<{ name: string }>(config);
	if (record && /^omp-omnigent-project:[a-f0-9-]+$/.test(record.name)) built.add(record.name);
};
const manage = (action: string, setup?: string) => manageImage(cwd, action, setup, signal);
const unavailable = () => ({ isError: true, content: [] });
const channel = bridge({ tools: () => [], brief: unavailable, inbox: unavailable, send: async () => unavailable() });
console.log(`Live ${locked ? "uv + Bun" : "requirements + npm"} project image: ${dir}`);
try {
	writeFileSync(join(cwd, ".env"), "NOT_FOR_SETUP=private\n");
	writeFileSync(join(cwd, "package.json"), "uncommitted\n");
	const receipt = await run(randomUUID(), "coord/image", "Prepare the Claude project environment.", [
		"-e", join(root, "live/coordinator.ts"), "--tools", "omni_image", "--models", "coord/image",
	], cwd);
	assert.match(receipt.text, /Prepared omp-omnigent-project:/);
	assert.ok(receipt.messages.some(m => m.role === "toolResult" && m.toolName === "omni_image" && !m.isError));
	remember();
	assert.match(await manage("build"), /Reused/);
	assert.match(await manage("status"), /automatic/);
	assert.equal(readFileSync(join(cwd, "package.json"), "utf8"), "uncommitted\n");
	writeFileSync(join(cwd, "package.json"), files["package.json"]);
	const image = await projectImage(await repository(cwd));
	assert.ok(image.digest);
	const checkSetup = `test "$(id -u)" != 0 && test -z "\${CLAUDE_CODE_OAUTH_TOKEN:-}" && test ! -e /run/omni.pub && test ! -e .env && test ! -e .git && test ! -e source-only && test -f package.json && test ! -e /workspace/source-only`;
	await assert.rejects(manage("build", `${checkSetup} && echo isolated >&2; exit 17`), /isolated/);
	assert.ok((await manage("status")).includes(image.name));
	console.log("PASS agent build, manifest-only context, cache hit, isolated installer and atomic failure");
	const task = await beginJob(cwd, "fixture-agent", "claude-native");
	assert.equal(task.job.image?.name, image.name);
	const vm = await connectGuest(task.job, channel.url, signal);
	try {
		await guest(task.job.id, ["bash", "-ec", `cd /workspace
			. /usr/local/lib/python3.12/site-packages/omnigent/resources/scripts/claude_tool_env.sh
			${probe} || exit 1
			test ! -e /opt/omp/project/source-only && test ! -e /opt/omp/project/package.json || exit 1
			echo changed > /opt/omp/project/worker-only
			echo prepared > result`], signal);
	} finally { vm.close(); await stopContainer(task.job.id); }
	assert.match((await finishJob(task.job, signal))!, /Merged/);
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(readFileSync(join(cwd, "result"), "utf8"), "prepared\n");
	assert.ok(!existsSync(join(cwd, ".venv")) && !existsSync(join(cwd, "node_modules")));
	console.log("PASS preinstalled Python and Node dependencies in worker and verifier, no reinstall or cross-VM writes");
	if (!locked) {
		await manage("build", `${checkSetup} || exit 1; mkdir -p bin; printf '#!/bin/sh\\necho isolated\\n' >bin/probe; chmod +x bin/probe`);
		remember();
		const custom = await projectImage(await repository(cwd));
		assert.notEqual(custom.name, image.name);
		const clean = join(dir, "probe");
		mkdirSync(clean);
		await verifyInContainer(realpathSync(clean), 'test "$(probe)" = isolated', signal, custom);
		await assert.rejects(verifyInContainer(realpathSync(clean), "true", signal, { ...custom, digest: "sha256:" + "0".repeat(64) }), /missing or changed/);
		console.log("PASS custom setup command and image digest enforcement");
	}
	await manage("reset");
	assert.equal((await projectImage(await repository(cwd))).name, baseImage);
	console.log("PASS reset to the default image");
} finally {
	channel.close();
	for (const vm of (await workerVMs(state)).values()) if (vm.owned) await stopContainer(vm.id, true);
	remember();
	for (const name of built) execFileSync("/usr/local/bin/container", ["image", "delete", name]);
	rmSync(dir, { recursive: true, force: true });
}
