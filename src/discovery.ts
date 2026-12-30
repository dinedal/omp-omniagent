import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isProjectTrusted } from "@oh-my-pi/pi-utils/project-trust";
import { syncAgentFiles } from "./agent-files";
import { catalogFor } from "./models";
import { listClaude, listGemini, type Pick } from "./pickers";
import { lockFile, read, savePrivate, stateRoot } from "./store";

interface Snapshot {
	gemini: Pick[];
	claude: Pick[];
	until: number;
	notes: string[];
}

// Only a successful listing may remove entries. One CLI being offline must not
// freeze the other, and a successful empty result is not a failed probe.
export async function probe(previous: Snapshot | undefined, gemini = listGemini, claude = listClaude): Promise<Snapshot> {
	const [g, c] = await Promise.allSettled([gemini(), claude()]);
	const notes: string[] = [];
	function result(name: string, value: PromiseSettledResult<Pick[]>, prior?: Pick[]) {
		if (value.status === "fulfilled") return value.value;
		notes.push(`${name} discovery unavailable. ${prior?.length ? "Showing the last known list." : "Check installation and login."}`);
		return prior ?? [];
	}
	return { gemini: result("agy", g, previous?.gemini), claude: result("Claude Code", c, previous?.claude),
		notes, until: Date.now() + 15 * 60_000 };
}

const agents = join(realpathSync(join(import.meta.dir, "..")), "agents");

export async function discover(force = false) {
	if (!isProjectTrusted()) return { catalog: catalogFor([], []), changed: false, notes: ["Untrusted workspace"], until: Infinity };
	const root = stateRoot();
	const file = join(root, "models-v1.json");
	return lockFile(join(root, "models.lock"), 20, async () => {
		const prior = read<Snapshot>(file);
		const data = !force && prior && prior.until > Date.now() ? prior : await probe(prior);
		const catalog = catalogFor(data.gemini, data.claude);
		const { changed, conflicts } = syncAgentFiles(agents, catalog.profiles);
		if (data !== prior) savePrivate(file, data);
		const notes = conflicts.length ? [...data.notes, `Preserved local overrides: ${conflicts.join(", ")}`] : data.notes;
		return { catalog, changed, notes, until: data.until };
	});
}
