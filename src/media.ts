import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Result } from "./bridge";

// Omnigent 0.27's MCP forwarder keeps only text when a result also contains media.
// A guest sees these files only via its read-only, task-specific attachment mount.
export class Media {
	constructor(private readonly mount?: string) {}
	#dir?: string;
	#seq = 0;

	relay(result: Result): Result {
		if (result.content.every(block => block.type === "text")) return result;
		return { isError: result.isError, content: result.content.map(block => {
			if (block.type === "text") return block;
			if (block.type === "video" && !block.data) {
				return { type: "text", text: `Video ${block.videoId}: use OMP video_read if available. Source: ${JSON.stringify(block.sourcePath)}` };
			}
			const extension = block.mimeType.split("/")[1];
			if (!block.data || !/^[a-z0-9]{1,10}$/i.test(extension)) {
				return { type: "text", text: `Cannot display this ${block.type}; tell the user the attachment is unavailable.` };
			}
			const dir = this.#dir ??= mkdtempSync(join(this.mount ?? realpathSync(tmpdir()), "omp-media-"));
			const path = join(dir, `${++this.#seq}.${extension}`);
			writeFileSync(path, block.data, { encoding: "base64", mode: 0o600, flag: "wx" });
			const visible = this.mount ? `/attachments${path.slice(this.mount.length)}` : path;
			return { type: "text", text: `OMP ${block.type} attachment (${block.mimeType}). Inspect with your built-in file tool this turn, not a desktop app: ${JSON.stringify(visible)}` };
		}) };
	}

	close() {
		if (this.#dir) rmSync(this.#dir, { recursive: true, force: true });
		this.#dir = undefined;
	}
}
