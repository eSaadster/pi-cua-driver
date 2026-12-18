import { setTimeout as sleep } from "node:timers/promises";
import { axResult, compactAX, parseAX, type AXNode, type Selector } from "./ax.js";
import { callTool, type CuaResult } from "./client.js";

export interface WindowInfo {
	window_id: number;
	pid?: number;
	title?: string;
	is_on_screen?: boolean;
	on_current_space?: boolean;
	z_index?: number;
	bounds?: { width: number; height: number };
}

export function windowsFor(details: Record<string, unknown>, pid: number): WindowInfo[] {
	if (!Array.isArray(details.windows)) return [];
	return details.windows.filter((w) => w && Number.isInteger(w.window_id) && (w.pid === undefined || w.pid === pid));
}

// Preserve the latest selectors and snapshot identity, not the raw tree or field values.
export interface Snapshot {
	selectors: Map<number, Selector>;
	indices: Set<number>;
	snapshotId?: string;
	uiTreeRevision?: number;
	query?: string;
	role: SnapshotRole;
}
export type SnapshotRole = "live" | "recovery" | "observation";
const snapshots = new Map<string, Snapshot>();
// Recently replaced snapshot IDs per window, so a stale index can be named in the error.
const superseded = new Map<string, string[]>();

export function clearSnapshots(): void {
	snapshots.clear();
	superseded.clear();
	unverified.clear();
	offSpacePids.clear();
}

export function recordedSelector(pid: number, windowId: number, index: number): Selector | undefined {
	return snapshots.get(`${pid}:${windowId}`)?.selectors.get(index);
}

export function liveSnapshot(pid: number, windowId: number): { snapshotId?: string; query?: string; role: SnapshotRole } | undefined {
	const snap = snapshots.get(`${pid}:${windowId}`);
	return snap && { snapshotId: snap.snapshotId, query: snap.query, role: snap.role };
}

export function snapshotToken(pid: number, windowId: number, index: number): string | undefined {
	const id = snapshots.get(`${pid}:${windowId}`)?.snapshotId;
	return id && Number.isSafeInteger(index) && index >= 0 ? `${id}:${index}` : undefined;
}

/**
 * Map an index to a token of the live snapshot, or refuse. An index is never
 * silently moved to another snapshot: it must appear in the live read, and a
 * caller-named snapshot_id must still be the live one.
 */
export function resolveToken(pid: number, windowId: number, index: number, expected?: string): string | undefined {
	const key = `${pid}:${windowId}`;
	const snap = snapshots.get(key);
	if (expected !== undefined && snap?.snapshotId !== expected) {
		const live = snap?.snapshotId ? `live snapshot is ${snap.snapshotId}` : "no live snapshot";
		throw new StaleIndexError(`Snapshot ${expected} is superseded (${live}). Re-read the window before reusing index ${index}.`);
	}
	if (!snap?.snapshotId) return undefined; // Legacy driver: it resolves indices from its own cache.
	if (!snap.indices.has(index)) {
		const scope = snap.query ? ` (query "${snap.query}")` : "";
		const older = superseded.get(key)?.at(-1);
		throw new StaleIndexError(`Index ${index} is not in live snapshot ${snap.snapshotId}${scope}${older ? `; it may come from superseded ${older}` : ""}. Re-read the window before using it.`);
	}
	return `${snap.snapshotId}:${index}`;
}

export class StaleIndexError extends Error {}

export function rememberSnapshot(pid: number, windowId: number, result: CuaResult, nodes: AXNode[], options: { query?: string; role?: SnapshotRole } = {}): void {
	const key = `${pid}:${windowId}`;
	const selectors = new Map<number, Selector>();
	const indices = new Set<number>();
	for (const { index, role, title, label, identifier } of nodes) {
		if (index === undefined) continue;
		indices.add(index);
		if (title || label || identifier) selectors.set(index, { role, title, label, identifier });
	}
	const previous = snapshots.get(key)?.snapshotId;
	snapshots.delete(key);
	if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!);
	const { snapshot_id, ui_tree_revision } = result.details;
	const snapshotId = typeof snapshot_id === "string" && /^s[0-9a-f]{8}$/.test(snapshot_id) ? snapshot_id : undefined;
	if (previous && previous !== snapshotId && superseded.get(key)?.at(-1) !== previous) {
		superseded.set(key, [...(superseded.get(key) ?? []), previous].slice(-4));
	}
	snapshots.set(key, {
		selectors, indices, snapshotId, query: options.query, role: options.role ?? "live",
		uiTreeRevision: typeof ui_tree_revision === "number" ? ui_tree_revision : undefined,
	});
	noteRead(pid, result.details);
}

// ---------------------------------------------------------------------------
// Unverified outcomes. After an input the driver could not confirm, the next
// input to that app waits for a read that shows the result. Off-Space windows
// can lag, so there it takes two identical reads at least 250 ms after the input.
// ---------------------------------------------------------------------------

interface Unverified { tool: string; at: number; offSpace: boolean; lastTree?: string; reads: number }
const unverified = new Map<number, Unverified>();
const offSpacePids = new Set<number>();

/** Whether the latest read of any window of this pid reported another Space. */
export function knownOffSpace(pid: number): boolean {
	return offSpacePids.has(pid);
}
const settleMs = 250;

export function isUnverified(details: Record<string, unknown>): boolean {
	return details.effect === "unverifiable" || details.committed === "unproven";
}

export function markUnverified(pid: number, tool: string, offSpace = false): void {
	unverified.set(pid, { tool, at: Date.now(), offSpace, reads: 0 });
}

function noteRead(pid: unknown, details: Record<string, unknown>): void {
	if (typeof pid !== "number") return;
	if (details.on_current_space === false || typeof details.off_space_staleness === "string") offSpacePids.add(pid);
	else if (details.on_current_space === true) offSpacePids.delete(pid);
	const pending = unverified.get(pid);
	if (!pending) return;
	const offSpace = pending.offSpace || details.on_current_space === false || typeof details.off_space_staleness === "string";
	if (!offSpace) {
		unverified.delete(pid);
		return;
	}
	pending.offSpace = true;
	const tree = typeof details.tree_markdown === "string" ? details.tree_markdown : "";
	const stable = pending.reads > 0 && (tree === pending.lastTree || /\bno change since\b/.test(tree));
	if (stable && Date.now() - pending.at >= settleMs) unverified.delete(pid);
	else {
		pending.reads++;
		pending.lastTree = tree;
	}
}

/** A refusal message when a previous input to this pid still needs a confirming read. */
export function reconcileBlock(pid: unknown): string | undefined {
	if (typeof pid !== "number") return;
	const pending = unverified.get(pid);
	if (!pending) return;
	const how = pending.offSpace
		? "The window is on another Space, so read it again at least 250 ms after the input until two reads agree, or ask the user to bring it forward."
		: "Read the window (cua_get_window_state) and check whether it took effect.";
	return `Blocked: the previous ${pending.tool} on pid ${pid} was not verified. ${how} Never repeat it blindly.`;
}

interface ReadOptions {
	mode?: "ax" | "som";
	image_out?: string;
	query?: string;
	since?: string;
	max_elements?: number;
	max_depth?: number;
	session?: string;
	role?: SnapshotRole;
}

export async function scanWindow(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}) {
	const key = `${pid}:${window_id}`;
	// A failed read leaves no live snapshot: indices from before it are not reused.
	const prior = snapshots.get(key);
	snapshots.delete(key);
	if (prior?.snapshotId) superseded.set(key, [...(superseded.get(key) ?? []), prior.snapshotId].slice(-4));
	const query = options.query?.trim() || undefined;
	const result = await callTool("get_window_state", {
		pid, window_id, capture_mode: options.mode ?? "ax", screenshot_out_file: options.image_out, query,
		...(options.since !== undefined && { since: options.since }),
		...(options.max_elements !== undefined && { max_elements: options.max_elements }),
		...(options.max_depth !== undefined && { max_depth: options.max_depth }),
		...(options.session !== undefined && { session: options.session }),
	}, { signal, timeout: options.mode === "som" ? 30_000 : 15_000, raw: true });
	if (result.isError) return { result, nodes: [] as AXNode[], diff: undefined as string | undefined };
	return { result, ...recordRead(pid, window_id, result, { query, role: options.role, since: options.since !== undefined, prior }) };
}

/** Remember a full or diff read (including a run_steps observation) as the live snapshot. */
export function recordRead(pid: number, window_id: number, result: CuaResult, options: { query?: string; role?: SnapshotRole; since?: boolean; prior?: Snapshot }) {
	const prior = options.prior ?? snapshots.get(`${pid}:${window_id}`);
	const source = String(result.details.tree_markdown ?? result.content.find((part) => part.type === "text")?.text ?? "");
	if (options.since && isDiff(source)) {
		const nodes = mergeDiff(prior, source);
		rememberSnapshot(pid, window_id, result, nodes, { query: options.query, role: options.role });
		return { nodes, diff: source as string | undefined };
	}
	const nodes = parseAX(source);
	rememberSnapshot(pid, window_id, result, nodes, { query: options.query, role: options.role });
	return { nodes, diff: undefined as string | undefined };
}

// A diff read lists only changed rows (+ added, ~ changed, - removed), or "no change since".
export function isDiff(text: string): boolean {
	return /^\s*[+~]\s*(?:[-*]\s+)?\[\d+\]/m.test(text) || /^\s*-\s+\[\d+\].*$/m.test(text) && /^\s*[+~]/m.test(text) ||
		/\bno change since\b/.test(text) || /^\s*reindexed:/m.test(text);
}

// Carry the unchanged rows of the previous snapshot into the new snapshot ID.
// If the driver reindexed, keep only rows the diff itself names.
function mergeDiff(previous: Snapshot | undefined, text: string): AXNode[] {
	const changed: AXNode[] = [];
	const removed = new Set<number>();
	for (const line of text.split("\n")) {
		const match = /^\s*([+~-])\s*(?:[-*]\s+)?(\[\d+\]\s*AX\w+.*)$/.exec(line);
		if (!match) continue;
		const [node] = parseAX(match[2]);
		if (!node || node.index === undefined) continue;
		if (match[1] === "-") removed.add(node.index);
		else changed.push(node);
	}
	if (/^\s*reindexed:/m.test(text) || !previous) return changed;
	const byIndex = new Map<number, AXNode>();
	for (const index of previous.indices) {
		if (removed.has(index)) continue;
		const selector = previous.selectors.get(index);
		byIndex.set(index, { ...(selector ?? { role: "AXUnknown" }), index, depth: 0, state: "" });
	}
	for (const node of changed) byIndex.set(node.index!, node);
	return [...byIndex.values()];
}

export async function readWindow(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}): Promise<CuaResult> {
	const { result, nodes, diff } = await scanWindow(pid, window_id, signal, options);
	if (result.isError) return result;
	const query = options.query?.trim() || undefined;
	// A diff read is already a short change list; show it as the driver sent it.
	return axResult(result, diff ?? compactAX(nodes, query), { pid, window_id, query, ax_role: options.role ?? "live" });
}

export async function getWindowAX(pid: number, window_id: number, signal?: AbortSignal, query?: string, role?: SnapshotRole): Promise<CuaResult> {
	return readWindow(pid, window_id, signal, { query, role });
}

function rank(w: WindowInfo): number {
	// WindowServer also reports tiny overlays and untitled strips above browser windows.
	const area = w.bounds ? w.bounds.width * w.bounds.height : 0;
	return Number(!!w.title?.trim()) * 8 + Number(!!w.is_on_screen) * 4 + Number(w.on_current_space !== false) * 2 + Number(area > 40_000);
}

export async function launchWithAX(args: Record<string, unknown>, signal?: AbortSignal): Promise<CuaResult> {
	const { arguments: additional_arguments, ...rest } = args;
	const launch = await callTool("launch_app", { ...rest, additional_arguments }, { signal, timeout: 15_000 });
	const pid = launch.details.pid;
	if (launch.isError || typeof pid !== "number") return launch;
	let windows = windowsFor(launch.details, pid);
	let window_id: number | undefined;
	try {
		// Cold starts can return before WindowServer exposes the first window.
		for (const delay of [0, 100, 250]) {
			if (windows.length) break;
			if (delay) await sleep(delay, undefined, { signal });
			const listed = await callTool("list_windows", { pid }, { signal });
			if (listed.isError) throw new Error(listed.content.find((part) => part.type === "text")?.text);
			windows = windowsFor(listed.details, pid);
		}
		const selected = [...windows].sort((a, b) => rank(b) - rank(a) || (b.z_index ?? 0) - (a.z_index ?? 0))[0];
		if (!selected) throw new Error("No window available yet. Use cua_list_windows before acting.");
		window_id = selected.window_id;
		const ax = await getWindowAX(pid, window_id, signal);
		if (ax.isError) throw new Error(ax.content.find((part) => part.type === "text")?.text);
		// Keep the snapshot identity and Space metadata of the read, not only the launch reply.
		const { snapshot_id, ui_tree_revision, on_current_space, off_space_staleness } = ax.details;
		const result = axResult(launch, String(ax.details.tree_markdown), {
			pid, window_id, windows, snapshot_id, ui_tree_revision, on_current_space, off_space_staleness, ax_role: "live",
		});
		const metadata = JSON.stringify({
			name: launch.details.name, bundle_id: launch.details.bundle_id, title: selected.title,
			windows: windows.map(({ window_id, title }) => ({ window_id, title })),
		});
		const body = result.content[0];
		if (body.type === "text") body.text = `${metadata}\n${body.text}`;
		return result;
	} catch (error) {
		signal?.throwIfAborted();
		// Launch already succeeded. Report missing AX state without inviting a second launch.
		const ax_error = error instanceof Error ? error.message : String(error);
		const details = { ...launch.details, windows, window_id: window_id ?? null, ax_error };
		return { content: [{ type: "text", text: JSON.stringify(details) }], details, structuredContent: details };
	}
}
