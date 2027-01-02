import type { PreparedSnapshot } from "./checkout";

type Registered = PreparedSnapshot & { info: { ref: string } };

// Resolution is deliberate: ordinary authors must not receive unrelated
// evidence, and only the named conflicts can be closed by this return.
export function resolutionIds(context: string, task: string) {
	const ids: string[] = [];
	for (const value of [context, task]) {
		for (const [, line] of value.matchAll(/^[ \t]*Omni-Resolve:([^\r\n]*)/gim)) {
			for (const id of line.trim().split(/\s+/)) {
				if (!/^[a-f0-9]{16}$/.test(id)) throw new Error("Use Omni-Resolve: followed by space-separated conflict work IDs");
				if (!ids.includes(id)) ids.push(id);
			}
		}
	}
	return ids.sort();
}

// OMP saves the normalized agent kind, not the original selector. Carry the
// non-secret ref in the task too. No file path or patch travels with it.
export function snapshotMarker(task: string) {
	return /^\s*Omni-Snapshot:[ \t]*(\S*)/im.exec(task)?.[1];
}

export class Snapshots {
	#refs = new Map<string, { session: string; prepared: Registered }>();

	register(session: string, value: PreparedSnapshot) {
		// Re-registering identical bytes must not multiply packs or change the
		// synthetic commit the coordinator has already handed to workers.
		for (const entry of this.#refs.values()) {
			const { info, root } = entry.prepared;
			if (session === entry.session && root === value.root && info.baseSha === value.info.baseSha &&
				info.treeSha === value.info.treeSha && info.patchSha256 === value.info.patchSha256) return entry.prepared;
		}
		const ref = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
		const prepared = { ...value, info: { ...value.info, ref } };
		this.#refs.set(ref, { session, prepared });
		return prepared;
	}

	clear() { this.#refs.clear(); }

	get(session: string | undefined, ref: string) {
		const entry = this.#refs.get(ref);
		if (!entry || entry.session !== session) {
			throw new Error("Unknown or expired snapshot ref. Call omni_snapshot in this OMP session, then append @<ref> after the role and optional effort.");
		}
		return entry.prepared;
	}

	// Accept explicit directives and the farm's paired Git assertions only.
	// Never guess from a worker name, a lone commit mention or the latest ref.
	forTask(session: string | undefined, ref: string | undefined, context: string, task: string) {
		let selected = ref === undefined ? undefined : this.get(session, ref);
		for (const text of [context, task]) {
			for (const [, id, legacy] of text.matchAll(/^[ \t]*(?:Omni-Snapshot:[ \t]*(\S*)|Pinned snapshot[ \t]+([a-f0-9]{16})\b)/gim)) {
				const pin = this.get(session, id ?? legacy);
				if (selected && selected !== pin) throw new Error("Conflicting snapshot refs. Supply one matching @ref per worker.");
				selected = pin;
			}
		}
		for (const text of [context, task]) {
			for (const [, head, tree] of text.matchAll(/`?git rev-parse HEAD`? equals `?(\w+)`? and `?git rev-parse HEAD\^\{tree\}`? equals `?(\w+)/gi)) {
				const requiredHead = head.toLowerCase(), requiredTree = tree.toLowerCase();
				const matches = ({ info }: PreparedSnapshot) => info.headSha === requiredHead && info.treeSha === requiredTree;
				if (selected && !matches(selected)) {
					const { ref, headSha, treeSha } = selected.info;
					throw new Error(`Snapshot @${ref} conflicts with the assignment. Use headSha=${headSha} and treeSha=${treeSha} from omni_snapshot.`);
				}
				if (!selected) {
					for (const entry of this.#refs.values()) {
						if (entry.session !== session || !matches(entry.prepared)) continue;
						if (selected) throw new Error("Ambiguous snapshot. Append the exact @ref to tasks[].agent.");
						selected = entry.prepared;
					}
					if (!selected) throw new Error("No registered snapshot matches the required HEAD and tree. Check omni_snapshot headSha and treeSha and append @ref to tasks[].agent. Not falling back to HEAD.");
				}
			}
		}
		return selected;
	}
}
