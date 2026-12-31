function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readLabel(path: unknown) {
	return typeof path === "string" && /(?:^|\/)\.git(?:\/|$)/.test(path) && !/(?:^|\/)\.\.(?:\/|$)/.test(path)
		? ".git metadata read" : "read";
}

function action(item: unknown) {
	if (!record(item) || !record(item.params)) return "review";
	const params = item.params;
	if (record(params.permission_spec)) {
		// AGY copies every resource target into `command`, including file paths.
		const resource = params.permission_spec.resource;
		if (!record(resource) || typeof resource.action !== "string") return "review";
		switch (resource.action.toUpperCase().replace(/^(?:RESOURCE_|PERMISSION_)?ACTION_/, "")) {
			case "READ": case "READ_FILE": return readLabel(resource.target);
			case "WRITE": case "EDIT": case "WRITE_FILE": case "EDIT_FILE": return "edit";
			case "COMMAND": case "EXECUTE": case "RUN_COMMAND": return "command";
			default: return "review";
		}
	}
	switch (params.tool_name) {
		case "Read": return readLabel(record(params.tool_input) && params.tool_input.file_path);
		case "Edit": case "Write": case "MultiEdit": case "NotebookEdit": return "edit";
		case "Bash": return "command";
		default: return "review";
	}
}

export function approvalSummary(pending: readonly unknown[]): string {
	if (!pending.length) return "Waiting for human input";
	const counts = { read: 0, ".git metadata read": 0, edit: 0, command: 0, review: 0 };
	for (const item of pending) counts[action(item)]++;
	const labels = [];
	for (const [label, count] of Object.entries(counts)) {
		if (count) labels.push(`${count} ${label}${count === 1 ? "" : "s"}`);
	}
	return labels.join(", ");
}
