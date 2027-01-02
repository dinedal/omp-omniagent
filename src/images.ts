import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dependencyInputs, repository, snapshotInputs, type PreparedSnapshot } from "./checkout";
import { baseImage, buildProject, imageDigest, type RuntimeImage } from "./container";
import { identity, lockFile, project, read, savePrivate } from "./store";

type Repo = Awaited<ReturnType<typeof repository>>;
interface Prepared extends RuntimeImage {
	base: string;
	digest: string;
	inputs: string;
	recipe: string;
	files: string[];
}
const assets = join(import.meta.dir, "..", "container");
const selection = (repo: Repo, inputs?: string) => join(project(repo.root), inputs ? `image-${inputs}.json` : "image.json");

// This private selection is written by the coordinator, not by the guest or a
// file in the repository. A changed lockfile never silently runs an old image.
export async function projectImage(repo: Repo): Promise<RuntimeImage> {
	const pinned = repo.snapshot?.inputs;
	const current = (pinned && read<Prepared>(selection(repo, pinned))) || read<Prepared>(selection(repo));
	if (!current) return { name: baseImage };
	if (current.base !== baseImage || current.inputs !== (pinned ?? (await dependencyInputs(repo.root, repo.base)).key)) {
		if (pinned) throw new Error("Snapshot dependencies differ from the Claude image. Use omni_image --action build for the active integration target or add --ref for a manual snapshot.");
		throw new Error("Project dependencies or sandbox changed. Run /omni image build or /omni image reset before delegating.");
	}
	return current;
}

function automatic(files: string[]) {
	const commands = [];
	if (files.includes("uv.lock") && files.includes("pyproject.toml")) commands.push("uv sync --locked --no-install-project");
	else if (files.includes("requirements.txt")) commands.push('uv venv --quiet "$UV_PROJECT_ENVIRONMENT"', "uv pip install -r requirements.txt");
	if (files.includes("package.json")) {
		if (files.includes("bun.lock") || files.includes("bun.lockb")) commands.push("bun install --frozen-lockfile --ignore-scripts");
		else if (files.includes("package-lock.json")) commands.push("npm ci --ignore-scripts --no-audit --no-fund");
	}
	return commands.join("\n");
}

export function imageHint(files: string[], ref: string) {
	return automatic(files) ? `If Claude needs these dependencies, use omni_image --action build --ref ${ref}.` :
		"No automatic Claude dependency build for this snapshot. Skip omni_image unless providing custom --setup.";
}

export async function manageImage(cwd: string, action: string, setup: string | undefined, signal: AbortSignal, snapshot?: PreparedSnapshot) {
	const repo = await repository(cwd);
	if (snapshot && (snapshot.root !== repo.root || action !== "build")) throw new Error("Use a snapshot ref only for a build in its original project");
	const path = selection(repo, snapshot?.info.inputs);
	if (action !== "build" && setup) throw new Error("Setup is only valid for image build");
	if (action === "status") {
		const saved = read<Prepared>(path);
		if (!saved) return `Default Claude image: ${baseImage}`;
		const image = await projectImage(repo);
		if (await imageDigest(image.name, signal) !== saved.digest) throw new Error("Project image changed. Rebuild or reset it.");
		return `Project image: ${image.name} · ${saved.automatic ? "automatic" : "custom"} · ${saved.files.join(", ") || "no inputs"}`;
	}
	if (action !== "build" && action !== "reset") throw new Error("Usage: /omni image [status | build [setup command] | reset]");
	return lockFile(join(project(repo.root), "image.lock"), 0, async () => {
		if (action === "reset") {
			await rm(path, { force: true });
			return `New Claude work uses ${baseImage}. Previous images are retained for existing jobs.`;
		}
		if (setup && (/\$\$SEC\d+\$\$|<SEC(?:\s|>)|\x00/i.test(setup) || setup.length > 8192)) throw new Error("Use a short, credential-free image setup command");
		const inputs = snapshot ? snapshotInputs(snapshot) : await dependencyInputs(repo.root, repo.base);
		const script = setup || automatic(inputs.names);
		if (!script) throw new Error("No supported committed root dependencies. Skip the build or supply --setup. Automatic builds need uv.lock with pyproject.toml, requirements.txt, or package.json with an npm/Bun lockfile.");
		const recipe = identity(baseImage, inputs.key, script);
		const current = read<Prepared>(path);
		if (current?.recipe === recipe && await imageDigest(current.name, signal) === current.digest) return `Reused project image ${current.name}`;
		const temp = await mkdtemp(join(await realpath(tmpdir()), "omp-image-"));
		const context = join(temp, "context");
		const deps = join(temp, "deps");
		const scripts = join(temp, "scripts");
		try {
			await mkdir(deps);
			await mkdir(context);
			await mkdir(scripts);
			await inputs.copyTo(deps);
			await copyFile(join(assets, "project-env"), join(scripts, "project-env"));
			await writeFile(join(scripts, "setup"), `set -eu\ncd /opt/omp/project\n. /workspace/project-env\n${script}\n`, { mode: 0o600 });
			await copyFile(join(assets, "project-env"), join(context, "project-env"));
			const extra = await readFile(join(assets, "Projectfile"), "utf8");
			await writeFile(join(context, "Containerfile"), `FROM ${baseImage}\n${extra}`);
			const name = `omp-omnigent-project:${identity(repo.root).slice(0, 12)}-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
			const digest = await buildProject(name, temp, inputs.names, signal);
			if (!snapshot && (await dependencyInputs(repo.root, "HEAD")).key !== inputs.key) throw new Error("Dependencies changed during preparation. Build the project image again.");
			signal.throwIfAborted();
			const image: Prepared = { name, digest, base: baseImage, inputs: inputs.key, files: inputs.names, automatic: !setup, recipe };
			savePrivate(path, image);
			return `Prepared ${name} for ${snapshot ? "matching snapshot dependencies" : "new Claude workers and verification"} · ${inputs.names.join(", ") || "custom setup"}`;
		} finally { await rm(temp, { recursive: true, force: true }); }
	});
}
