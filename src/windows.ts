import { setTimeout as sleep } from "node:timers/promises";
import { axResult, compactAX, parseAX, type AXNode, type Selector } from "./ax.js";
import { callTool, type CuaResult } from "./client.js";

export interface WindowInfo {
	window_id: number;
	pid?: number;
	title?: string;
	is_on_screen?: boolean;
	z_index?: number;
	bounds?: { width: number; height: number };
}

export function windowsFor(details: Record<string, unknown>, pid: number): WindowInfo[] {
	if (!Array.isArray(details.windows)) return [];
	return details.windows.filter((w) => w && Number.isInteger(w.window_id) && (w.pid === undefined || w.pid === pid));
}

// Preserve the latest selectors and snapshot identity, not the raw tree or field values.
interface Snapshot {
	selectors: Map<number, Selector>;
	snapshotId?: string;
	uiTreeRevision?: number;
}
const snapshots = new Map<string, Snapshot>();

export function clearSnapshots(): void {
	snapshots.clear();
}

export function recordedSelector(pid: number, windowId: number, index: number): Selector | undefined {
	return snapshots.get(`${pid}:${windowId}`)?.selectors.get(index);
}

export function snapshotToken(pid: number, windowId: number, index: number): string | undefined {
	const id = snapshots.get(`${pid}:${windowId}`)?.snapshotId;
	return id && Number.isSafeInteger(index) && index >= 0 ? `${id}:${index}` : undefined;
}

export function rememberSnapshot(pid: number, windowId: number, result: CuaResult, nodes: AXNode[]): void {
	const key = `${pid}:${windowId}`;
	const selectors = new Map<number, Selector>();
	for (const { index, role, title, label, identifier } of nodes) {
		if (index !== undefined && (title || label || identifier)) selectors.set(index, { role, title, label, identifier });
	}
	snapshots.delete(key);
	if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!);
	const { snapshot_id, ui_tree_revision } = result.details;
	snapshots.set(key, {
		selectors,
		snapshotId: typeof snapshot_id === "string" && /^s[0-9a-f]{8}$/.test(snapshot_id) ? snapshot_id : undefined,
		uiTreeRevision: typeof ui_tree_revision === "number" ? ui_tree_revision : undefined,
	});
}

interface ReadOptions {
	mode?: "ax" | "som";
	image_out?: string;
	query?: string;
}

export async function scanWindow(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}) {
	const key = `${pid}:${window_id}`;
	snapshots.delete(key);
	const result = await callTool("get_window_state", {
		pid, window_id, capture_mode: options.mode ?? "ax", screenshot_out_file: options.image_out,
		query: options.query?.trim() || undefined,
	}, { signal, timeout: options.mode === "som" ? 30_000 : 15_000, raw: true });
	if (result.isError) return { result, nodes: [] };
	const source = result.details.tree_markdown ?? result.content.find((part) => part.type === "text")?.text ?? "";
	const nodes = parseAX(String(source));
	rememberSnapshot(pid, window_id, result, nodes);
	return { result, nodes };
}

export async function readWindow(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}): Promise<CuaResult> {
	const { result, nodes } = await scanWindow(pid, window_id, signal, options);
	if (result.isError) return result;
	return axResult(result, compactAX(nodes, options.query), { pid, window_id });
}

export async function getWindowAX(pid: number, window_id: number, signal?: AbortSignal, query?: string): Promise<CuaResult> {
	return readWindow(pid, window_id, signal, { query });
}

function rank(w: WindowInfo): number {
	// WindowServer also reports tiny overlays and untitled strips above browser windows.
	const area = w.bounds ? w.bounds.width * w.bounds.height : 0;
	return Number(!!w.title?.trim()) * 4 + Number(!!w.is_on_screen) * 2 + Number(area > 40_000);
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
		const result = axResult(launch, String(ax.details.tree_markdown), { pid, window_id, windows });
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
