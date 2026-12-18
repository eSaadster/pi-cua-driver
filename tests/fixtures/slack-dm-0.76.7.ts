
export const title = "Build Team (DM) - Acme - 6 new items - Slack";
const offSpace = {
	on_current_space: false,
	off_space_staleness: "This window is on another Space and its app bundles a renderer that can pause painting while hidden, so this screenshot may show an older state; the accessibility tree is the better signal but can lag too, so confirm an action's effect in a later read or after the window is shown.",
};

function rows(outline: number, shift: number) {
	const row = outline + 70 + shift;
	return [
		`- [0] AXWindow "${title}" [actions=[raise]]`,
		"  - AXGroup (Acme)",
		"    - AXGroup (Home)",
		`      - [${outline}] AXOutline (Channels and direct messages)`,
		`        - [${row}] AXRow (Alex Doe (active)) [actions=[press]]`,
		`          - [${row + 3}] AXStaticText = "Alex Doe"`,
		`        - [${row + 4}] AXRow (Alex Doe, Sam) [actions=[press]]`,
		`          - [${row + 5}] AXStaticText = "Alex Doe"`,
	].join("\n") + "\n";
}

const common = (snapshot_id: string, ui_tree_revision: number) => ({
	app_name: "Slack", pid: 100, window_id: 200, window_title: title, snapshot_id, ui_tree_revision,
	element_count: 422, elements_complete: false, tree_format: "markdown", truncated: false, timeout_ms: 1000,
});

export const firstRead = { ...common("s0000055f", 1797601647686570), ...offSpace, tree_markdown: rows(48, 0) };
export const pressReply = {
	delivery: { mode: "background" }, effect: "unverifiable", route: "accessibility",
	hint: "The click was sent but nothing confirmed it. Read what changed before clicking again; a repeat can toggle or double-fire.",
	summary: "Sent, effect not verified: Performed AXPress on [118] AXRow \"\".",
};
export const offRead = (id: string, revision: number) => ({ ...common(id, revision), ...offSpace, tree_markdown: rows(43, 0) });
export const onRead = (id: string, revision: number) => ({ ...common(id, revision), tree_markdown: rows(32, 0) });
export const noChange = (id: string, since: string, revision: number, space: "off" | "on") => ({
	...common(id, revision), ...(space === "off" ? offSpace : {}), since, since_status: "no_change",
	diff_counts: { added: 0, changed: 0, removed: 0 }, invalidated_snapshot_ids: [since],
	tree_diff: `no change since ${since}. Rows and indices are as before; use snapshot_id ${id} in element_tokens (${id}:N).`,
});

export const listedWindow = {
	app_name: "Slack", pid: 100, window_id: 200, title, bounds: { height: 799, width: 1223, x: 217, y: 25 },
	current_space_id: 5, is_on_screen: false, layer: 0, on_current_space: false, space_ids: [6], z_index: null,
};
