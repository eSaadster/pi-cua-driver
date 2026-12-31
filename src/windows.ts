import { setTimeout as sleep } from "node:timers/promises";
import { joinRows, axResult, compactAX, parseAX, queryMatcher, type AXNode, type Selector } from "./ax.js";
import { callTool, type CuaResult } from "./client.js";
import { attachTimings, recordTiming, timedSync, withTimings } from "./metrics.js";
import { structuralSignature } from "./goal-observation.js";
import type { Progress } from "./progress.js";
import { pageHosts, pageState } from "./page.js";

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
	signature: string;
	windowTitle?: string;
	values: Map<number, string>;
	seq: number;
	observedAt: number;
	loose?: string;
}
export type SnapshotRole = "live" | "recovery" | "observation";
const snapshots = new Map<string, Snapshot>();
let readSeq = 0;
export function readSequence(): number {
	return readSeq;
}
// Recently replaced snapshot IDs per window, so a stale index can be named in the error.
const superseded = new Map<string, string[]>();

const clearHooks: Array<() => void> = [];
export function onClear(hook: () => void): void {
	clearHooks.push(hook);
}

export function clearSnapshots(): void {
	for (const hook of clearHooks) hook();
	snapshots.clear();
	superseded.clear();
	unverified.clear();
	offSpacePids.clear();
	parsedReads.clear();
	readFlights.clear();
}

export function snapshotOf(pid: number, windowId: number): Readonly<Snapshot> | undefined {
	return snapshots.get(`${pid}:${windowId}`);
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

function rememberSnapshot(pid: number, windowId: number, result: CuaResult, nodes: AXNode[],
	options: { query?: string; role?: SnapshotRole; signature: string; values?: Map<number, string>; loose?: string }): void {
	const key = `${pid}:${windowId}`;
	const selectors = new Map<number, Selector>();
	const indices = new Set<number>();
	const values = options.values ?? new Map<number, string>();
	for (const { index, role, title, label, identifier, value } of nodes) {
		if (index === undefined) continue;
		indices.add(index);
		if (title || label || identifier) selectors.set(index, { role, title, label, identifier });
		if (role === "AXTextArea" && value !== undefined) values.set(index, value);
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
		signature: options.signature, values, seq: ++readSeq, observedAt: performance.now(), loose: options.loose,
		windowTitle: typeof result.details.window_title === "string" ? result.details.window_title : undefined,
	});
}

export type UnverifiedReason = "unverifiable" | "suspected_noop" | "partial" | "lost";
interface Unverified {
	tool: string;
	at: number;
	reason: UnverifiedReason;
	windowId?: number;
	target?: Selector;
	titleBefore?: string;
	detail?: string;
	lastSignature?: string;
	lastQuery?: string;
	reads: number;
	stopped: boolean;
	hold: boolean;
}
const unverified = new Map<number, Unverified>();
const offSpacePids = new Set<number>();
const settleMs = 250;
export const maxOffSpaceReads = 4;

/** Whether the latest read of any window of this pid reported another Space. */
export function knownOffSpace(pid: number): boolean {
	return offSpacePids.has(pid);
}

export function unverifiedReason(details: Record<string, unknown>): UnverifiedReason | undefined {
	if (details.effect === "suspected_noop") return "suspected_noop";
	if (details.effect === "partial" || details.code === "type_text_incomplete") return "partial";
	if (details.effect === "unverifiable" || details.committed === "unproven") return "unverifiable";
}

export function isUnverified(details: Record<string, unknown>): boolean {
	return unverifiedReason(details) !== undefined;
}

export interface UnverifiedInput {
	windowId?: number;
	index?: number;
	reason?: UnverifiedReason;
	details?: Record<string, unknown>;
	hold?: boolean;
}

export function markUnverified(pid: number, tool: string, _offSpace = false, input: UnverifiedInput = {}): void {
	const { windowId, index, details = {} } = input;
	const snap = windowId === undefined ? undefined : snapshots.get(`${pid}:${windowId}`);
	let detail: string | undefined;
	const reason = input.reason ?? unverifiedReason(details) ?? "unverifiable";
	if (reason === "partial") {
		const sent = details.delivered_chars, wanted = details.requested_chars, from = details.retry_from_character;
		detail = `The driver reported ${sent ?? "some"} of ${wanted ?? "the"} characters typed${typeof from === "number" ? ` (resume at character ${from})` : ""}. Read the field and type only what is missing; never resend the whole text.`;
	} else if (reason === "suspected_noop") {
		detail = "The driver reported that the input probably did nothing (suspected_noop). Do not repeat it.";
	}
	unverified.set(pid, {
		tool, at: Date.now(), reason, windowId, detail, reads: 0, stopped: false, hold: input.hold ?? reason !== "unverifiable",
		target: index === undefined ? undefined : snap?.selectors.get(index), titleBefore: snap?.windowTitle,
	});
}

const rowRoles = new Set(["AXRow", "AXOutlineRow", "AXCell"]);

function reconciledNotes(pending: Unverified, how: string, title: string | undefined): string[] {
	const notes = [`Previous ${pending.tool} reconciled by ${how}. This read shows the current state; it does not prove the ${pending.tool} worked. Compare it with what the input should have changed.`];
	const target = pending.target;
	if (target && rowRoles.has(target.role) && pending.titleBefore !== undefined && title === pending.titleBefore) {
		const name = target.title ?? target.label ?? target.identifier;
		notes.push(`Window title is unchanged ("${title}") after pressing ${target.role} "${name}": a press on a row can select it without opening it. Treat the navigation as NOT done and do not press the row again in the background.`);
	}
	return notes;
}

function stopNote(pending: Unverified): string {
	return `Stop: ${pending.reads} reads of this off-Space window since the ${pending.tool} did not settle. More reads will not help. Ask the user to bring the window forward (the next read then reconciles), or end the task and report it. Do not route around this with the cua-driver CLI, foreground delivery or pixel input.`;
}

function noteRead(pid: number, windowId: number, read: NormalizedRead, signature: string, query: string | undefined): string[] {
	if (read.offSpace) offSpacePids.add(pid);
	else offSpacePids.delete(pid);
	const pending = unverified.get(pid);
	if (!pending || (pending.windowId !== undefined && pending.windowId !== windowId)) return [];
	let how: string | undefined;
	if (!read.offSpace) how = "an on-Space read";
	else if (Date.now() - pending.at >= settleMs && pending.lastSignature === signature && pending.lastQuery === query) how = "two matching off-Space reads";
	if (how) {
		unverified.delete(pid);
		return reconciledNotes(pending, how, read.title);
	}
	pending.lastSignature = signature;
	pending.lastQuery = query;
	pending.reads++;
	if (pending.reads >= maxOffSpaceReads) pending.stopped = true;
	return [pending.stopped ? stopNote(pending)
		: `Previous ${pending.tool} not reconciled yet (off-Space read ${pending.reads} of ${maxOffSpaceReads}). Read again with since:"latest" at least 250 ms after the input; a read that shows no change reconciles it.`];
}

/** A refusal message when a previous input to this pid still needs a confirming read. */
export function reconcileBlock(pid: unknown): string | undefined {
	if (typeof pid !== "number") return;
	const pending = unverified.get(pid);
	if (!pending) return;
	const head = `Blocked: the previous ${pending.tool} on pid ${pid} was not verified.${pending.detail ? ` ${pending.detail}` : ""}`;
	if (pending.stopped) return `${head} ${stopNote(pending)}`;
	const how = knownOffSpace(pid)
		? `The window is on another Space: read it again with since:"latest" at least 250 ms after the input; a read that shows no change reconciles it (at most ${maxOffSpaceReads} reads), or ask the user to bring it forward.`
		: "Read the window (cua_get_window_state) and check whether it took effect.";
	return `${head} ${how} Never repeat it blindly.`;
}

function lastWindow(pid: number): number | undefined {
	let last: number | undefined;
	for (const key of snapshots.keys()) if (key.startsWith(`${pid}:`)) last = Number(key.slice(key.indexOf(":") + 1));
	return last;
}

export async function settleInput(pid: number, read: () => Promise<CuaResult>, pause: (ms: number) => Promise<void> | void): Promise<CuaResult | undefined> {
	let last: CuaResult | undefined;
	for (let reads = 0; reads < maxOffSpaceReads; reads++) {
		const pending = unverified.get(pid);
		if (!pending || pending.stopped) break;
		await pause(last ? settleMs : Math.max(pending.at + settleMs - Date.now(), 0));
		last = await read();
		if (last.isError) break;
	}
	return last;
}

export async function settleReads(pid: number, windowId: number | undefined, signal?: AbortSignal, progress?: Progress): Promise<CuaResult | undefined> {
	const pending = unverified.get(pid);
	const window = windowId ?? pending?.windowId ?? lastWindow(pid);
	if (!pending || pending.stopped || pending.hold || window === undefined) return;
	const query = snapshots.get(`${pid}:${window}`)?.query;
	let reads = 0;
	const read = await settleInput(pid, () => {
		reads++;
		progress?.(`checking the window after ${pending.tool} (read ${reads})`);
		return readWindow(pid, window, signal, { query });
	}, (ms) => sleep(ms, undefined, { signal }));
	if (!read) return;
	const first = read.content.find((part) => part.type === "text");
	const text = first?.type === "text" ? first.text : "";
	if (read.isError) {
		return { ...read, content: [{ type: "text", text: `The read after the ${pending.tool} failed: ${text}\nRead the window before any further input.` }] };
	}
	const note = unverified.has(pid)
		? `ℹ Read ${reads} time(s) in this call; the ${pending.tool} is still not reconciled. Follow the note below.`
		: `ℹ Read ${reads} time(s) in this call: the tree below is the window after the ${pending.tool}, and the next input is not blocked. Do not read again to reconcile; check in this tree that the input did what you intended.`;
	return { ...read, content: [{ type: "text", text: `${note}\n${text}` }] };
}

const settledKeys = ["pid", "window_id", "snapshot_id", "ui_tree_revision", "on_current_space", "off_space_staleness", "query", "ax_role", "tree_markdown", "notes"];

export function withSettled(result: CuaResult, read: CuaResult | undefined, lines: string[] = []): CuaResult {
	if (!read && !lines.length) return result;
	const first = result.content.find((part) => part.type === "text");
	const own = first?.type === "text" ? first.text : "";
	const tree = read?.content.find((part) => part.type === "text");
	const details: Record<string, unknown> = { ...result.details };
	if (read && !read.isError) {
		for (const key of settledKeys) if (read.details[key] !== undefined) details[key] = read.details[key];
		details.action_summary = own.slice(0, 400);
	}
	return {
		...result, details, ...(result.structuredContent && { structuredContent: details }),
		content: [{ type: "text", text: [own, ...lines, ...(tree?.type === "text" ? [tree.text] : [])].join("\n") }, ...result.content.filter((part) => part !== first)],
	};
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
	/** "actionable" lists controls first (goal-ranked) and omits static text unless requested. */
	view?: "full" | "actionable";
	goal?: string;
	includeStaticText?: boolean;
	/** Do not join a read that may predate a refused action. Used for recovery revalidation. */
	fresh?: boolean;
}

export function stripScreenshots(result: CuaResult): CuaResult {
	const details = { ...result.details };
	let stripped = false;
	for (const key of Object.keys(details)) {
		if (key.startsWith("screenshot_") || key === "capture_id") {
			delete details[key];
			stripped = true;
		}
	}
	const content = result.content.filter((part) => part.type !== "image");
	if (!stripped && content.length === result.content.length) return result;
	return { ...result, content, details, ...(result.structuredContent && { structuredContent: details }) };
}

export async function confirmSpace(pid: number, window_id: number, details: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
	if (details.on_current_space !== undefined || typeof details.off_space_staleness === "string") return;
	if (!offSpacePids.has(pid)) return;
	const listed = await callTool("list_windows", { pid }, { signal }).catch(() => undefined);
	const window = listed && !listed.isError ? windowsFor(listed.details, pid).find((w) => w.window_id === window_id) : undefined;
	details.on_current_space = window ? window.on_current_space !== false : false;
}

// Parsed AX text is immutable. Reuse the nodes and signature by window and exact
// text, even when a new reply rotates its snapshot_id. Text equality guards
// against hash collisions; rememberSnapshot still refreshes every live token.
interface ParsedRead {
	text: string;
	nodes: AXNode[];
	signature: string;
}
const parsedReads = new Map<string, ParsedRead>();
const PARSED_MAX = 16;

function parsedKey(pid: number, windowId: number, text: string): string {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return `${pid}:${windowId}:h${(h >>> 0).toString(16)}`;
}

function rememberParsed(key: string, value: ParsedRead): void {
	parsedReads.delete(key);
	parsedReads.set(key, value);
	while (parsedReads.size > PARSED_MAX) parsedReads.delete(parsedReads.keys().next().value!);
}

function driverWalkMs(details: Record<string, unknown>): number | undefined {
	for (const key of ["walk_ms", "ax_walk_ms", "driver_ms", "elapsed_ms"]) {
		const value = details[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	}
	return undefined;
}

// Coalesce identical concurrent reads. A second caller asking for the same
// window, mode, query and options while the first RPC is in flight joins that
// RPC instead of queueing another AX walk behind it. Different queries are
// separate flights (they are not interchangeable). A caller that aborts leaves
// the flight; only when every waiter has left is the request cancelled.
interface ReadFlight {
	promise: Promise<ScanResult>;
	controller: AbortController;
	waiters: number;
}

interface ScanResult {
	result: CuaResult;
	nodes: AXNode[];
	diff: string | undefined;
	notes: string[];
}

const readFlights = new Map<string, ReadFlight>();

function readFlightKey(pid: number, windowId: number, options: ReadOptions): string {
	return JSON.stringify([
		pid, windowId, options.mode ?? "ax", options.image_out ?? "", options.query?.trim() || "",
		options.since ?? "", options.max_elements ?? null, options.max_depth ?? null,
		options.session ?? "", options.role ?? "live",
	]);
}

function joinFlight(flight: ReadFlight, signal?: AbortSignal): Promise<ScanResult> {
	flight.waiters++;
	return new Promise<ScanResult>((resolve, reject) => {
		let settled = false;
		const leave = () => flight.waiters--;
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		const onAbort = () => {
			if (settled) return;
			settled = true;
			leave();
			cleanup();
			if (flight.waiters <= 0) flight.controller.abort(signal?.reason);
			reject(signal?.reason ?? new Error("The operation was aborted."));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) return onAbort();
		flight.promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				leave();
				cleanup();
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				leave();
				cleanup();
				reject(error);
			},
		);
	});
}

export function scanWindow(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}): Promise<ScanResult> {
	if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("The operation was aborted."));
	if (options.fresh) return doScanWindow(pid, window_id, signal ?? new AbortController().signal, options);
	const key = readFlightKey(pid, window_id, options);
	let flight = readFlights.get(key);
	if (!flight) {
		const controller = new AbortController();
		const entry: ReadFlight = { controller, waiters: 0, promise: undefined as unknown as Promise<ScanResult> };
		entry.promise = doScanWindow(pid, window_id, controller.signal, options).finally(() => {
			if (readFlights.get(key) === entry) readFlights.delete(key);
		});
		// Keep an observed rejection for the case where every waiter aborts.
		void entry.promise.catch(() => undefined);
		readFlights.set(key, entry);
		flight = entry;
	}
	return joinFlight(flight, signal);
}

async function doScanWindow(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}): Promise<ScanResult> {
	const key = `${pid}:${window_id}`;
	// A failed read leaves no live snapshot: indices from before it are not reused.
	const prior = snapshots.get(key);
	snapshots.delete(key);
	if (prior?.snapshotId) superseded.set(key, [...(superseded.get(key) ?? []), prior.snapshotId].slice(-4));
	const query = options.query?.trim() || undefined;
	let since = options.since;
	if (since === "latest") since = prior?.snapshotId && prior.query === query ? prior.snapshotId : undefined;
	if (query) since = undefined;
	const mode = options.mode ?? "ax";
	const max_elements = options.max_elements ?? (query ? wideElements : undefined);
	let result = await callTool("get_window_state", {
		pid, window_id, capture_mode: mode, screenshot_out_file: options.image_out,
		...(since !== undefined && { since }),
		...(max_elements !== undefined && { max_elements }),
		...(options.max_depth !== undefined && { max_depth: options.max_depth }),
		...(options.session !== undefined && { session: options.session }),
	}, { signal, timeout: mode === "som" ? 30_000 : 15_000, raw: true });
	if (mode === "ax" && !options.image_out) result = stripScreenshots(result);
	const walkMs = driverWalkMs(result.details);
	if (walkMs !== undefined) recordTiming("driver", walkMs);
	if (result.isError) return { result, nodes: [] as AXNode[], diff: undefined as string | undefined, notes: [] as string[] };
	await confirmSpace(pid, window_id, result.details, signal);
	return { result, ...recordRead(pid, window_id, result, { query, role: options.role, since: since !== undefined, prior }) };
}


export type ReadKind = "full" | "diff" | "no_change";
export interface NormalizedRead {
	kind: ReadKind;
	text: string;
	baseline?: string;
	status?: string;
	offSpace: boolean;
	title?: string;
}

const snapshotPattern = /^s[0-9a-f]{8}$/;
const noChange = /\bno change since\b/;

export function normalizeRead(details: Record<string, unknown>, fallbackText = "", sinceRequested = false): NormalizedRead {
	const status = typeof details.since_status === "string" ? details.since_status : undefined;
	const baseline = typeof details.since === "string" && snapshotPattern.test(details.since) ? details.since : undefined;
	const offSpace = details.on_current_space === false || typeof details.off_space_staleness === "string";
	const title = typeof details.window_title === "string" ? details.window_title : undefined;
	const base = { baseline, status, offSpace, title };
	const diff = typeof details.tree_diff === "string" ? details.tree_diff : undefined;
	const tree = typeof details.tree_markdown === "string" ? details.tree_markdown : undefined;
	if (status === "no_change") return { ...base, kind: "no_change", text: diff ?? tree ?? fallbackText };
	if (diff !== undefined && status !== "no_baseline") return { ...base, kind: noChange.test(diff) ? "no_change" : "diff", text: diff };
	const text = tree ?? fallbackText;
	if (status !== "no_baseline" && (sinceRequested || status !== undefined) && isDiff(text)) {
		return { ...base, kind: noChange.test(text) ? "no_change" : "diff", text };
	}
	return { ...base, kind: "full", text };
}

export const wideElements = 2000;

export function recordRead(pid: number, window_id: number, result: CuaResult, options: { query?: string; role?: SnapshotRole; since?: boolean; prior?: Snapshot }) {
	const prior = options.prior ?? snapshots.get(`${pid}:${window_id}`);
	const text = result.content.find((part) => part.type === "text")?.text ?? "";
	const read = normalizeRead(result.details, text, options.since === true);
	const id = typeof result.details.snapshot_id === "string" ? result.details.snapshot_id : "unnamed";
	let nodes: AXNode[];
	let diff: string | undefined;
	let signature: string;
	let values: Map<number, string> | undefined;
	let loose: string | undefined;
	const notes: string[] = [];
	if (read.kind === "full") {
		const key = parsedKey(pid, window_id, read.text);
		const cached = parsedReads.get(key);
		if (cached && cached.text === read.text) {
			nodes = cached.nodes;
			signature = cached.signature;
			// Refresh recency for the bounded cache.
			rememberParsed(key, cached);
		} else {
			const parsed = timedSync("parse", () => {
				const parsedNodes = parseAX(read.text);
				return { nodes: parsedNodes, signature: structuralSignature(parsedNodes) };
			});
			nodes = parsed.nodes;
			signature = parsed.signature;
			rememberParsed(key, { text: read.text, ...parsed });
		}
		const matches = queryMatcher(options.query);
		const kept = matches ? nodes.filter(matches) : nodes;
		if (matches) signature = structuralSignature(kept);
		loose = structuralSignature(kept.map((node) => ({ ...node, state: node.state.split(" ").filter((part) => !/^selected(?:=|$)/.test(part)).join(" ") })));
	} else {
		diff = read.text;
		const sameBase = !!prior && (prior.snapshotId === undefined ? read.baseline === undefined : read.baseline === undefined || read.baseline === prior.snapshotId);
		const clash = prior && sameBase && prior.query === options.query ? movedFocus(prior, read.text) : undefined;
		if (clash) {
			nodes = mergeDiff(undefined, read.text);
			signature = `unknown:${id}`;
			notes.push(clash);
		} else if (prior && sameBase && prior.query === options.query) {
			nodes = mergeDiff(prior, read.text);
			const reindexed = /^\s*reindexed:/m.test(read.text);
			signature = read.kind === "no_change" && !reindexed ? prior.signature : `changed:${id}`;
			if (!reindexed) values = new Map([...prior.values].filter(([index]) => nodes.some((node) => node.index === index)));
			if (read.kind === "no_change" && !reindexed) loose = prior.loose;
		} else {
			nodes = mergeDiff(undefined, read.text);
			signature = `unknown:${id}`;
			notes.push(`This diff is against ${read.baseline ?? "an unknown snapshot"}, not the rows you last saw${prior?.snapshotId ? ` (${prior.snapshotId})` : ""}. Only rows it names are usable: read the window without since before acting on other indices.`);
		}
	}
	rememberSnapshot(pid, window_id, result, nodes, { query: options.query, role: options.role, signature, values, loose });
	notes.push(...noteRead(pid, window_id, read, signature, options.query));
	const cut = truncationNote(result.details, options.query);
	if (cut) notes.push(cut);
	return { nodes, diff, notes };
}

export function truncationNote(details: Record<string, unknown>, query?: string): string | undefined {
	if (details.truncated !== true) return;
	const head = "The driver stopped before the end of this window, so a control missing below may still exist.";
	if (details.truncation_reason === "timeout" || details.truncation_reason === "app_unresponsive") return `${head} The app answered too slowly: read again.`;
	return `${head} ${query ? "Narrow the query, or scroll the target into view and read again." : `Read with query to search up to ${wideElements} elements.`}`;
}

function movedFocus(prior: Snapshot, text: string): string | undefined {
	const focus = /focused element is \[(\d+)\] (AX\w+) "([^"]+)"/.exec(text);
	if (!focus) return;
	const index = Number(focus[1]);
	const named = (selector: Selector | undefined) => selector?.role === focus[2] && (selector.title ?? selector.label) === focus[3];
	if (named(prior.selectors.get(index))) return;
	const elsewhere = [...prior.selectors].find(([at, selector]) => at !== index && named(selector))?.[0];
	const here = prior.selectors.get(index);
	if (elsewhere === undefined && !here) return;
	return `The driver names [${index}] ${focus[2]} "${focus[3]}" as focused, but the rows carried from earlier reads list ${elsewhere === undefined ? `[${index}] as ${here!.role} "${here!.title ?? here!.label ?? here!.identifier}"` : `that control as [${elsewhere}]`}. The indices moved without a reindex notice, so the earlier rows are dropped: read the window without since before acting on an index.`;
}

// A diff read lists only changed rows (+ added, ~ changed, - removed), or "no change since".
export function isDiff(text: string): boolean {
	return /^\s*[+~]\s*(?:[-*]\s+)?\[\d+\]/m.test(text) || /^\s*-\s+\[\d+\].*$/m.test(text) && /^\s*[+~]/m.test(text) ||
		noChange.test(text) || /^\s*reindexed:/m.test(text);
}

// Carry the unchanged rows of the previous snapshot into the new snapshot ID.
function mergeDiff(previous: Snapshot | undefined, text: string): AXNode[] {
	const changed: AXNode[] = [];
	const removed = new Set<number>();
	for (const line of joinRows(text, /^\s*[+~-]\s*(?:[-*]\s+)?(?:\[\d+\]\s*)?AX\w+/)) {
		const match = /^\s*([+~-])\s*(?:[-*]\s+)?(\[\d+\]\s*AX\w+[\s\S]*)$/.exec(line);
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
	const { value, timings } = await withTimings(() => readWindowInner(pid, window_id, signal, options));
	return attachTimings(value, timings);
}

async function readWindowInner(pid: number, window_id: number, signal?: AbortSignal, options: ReadOptions = {}): Promise<CuaResult> {
	return present(pid, window_id, await scanWindow(pid, window_id, signal, options), options);
}

function present(pid: number, window_id: number, { result, nodes, diff, notes }: ScanResult, options: ReadOptions): CuaResult {
	if (result.isError) return result;
	const query = options.query?.trim() || undefined;
	// A diff read is already a short change list; show it as the driver sent it.
	const at = performance.now();
	const body = diff ?? compactAX(nodes, query, { view: options.view, goal: options.goal, includeStaticText: options.includeStaticText });
	recordTiming("compact", performance.now() - at);
	const out = axResult(result, body, { pid, window_id, query, ax_role: options.role ?? "live" });
	return withNotes(out, notes);
}

const pageGraceMs = 1_500;
const pageBudgetMs = 5_000;

async function readPage(pid: number, window_id: number, hosts: string[], signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const started = performance.now();
	let last: string | undefined;
	for (let wait = 100; ; wait = Math.min(wait * 1.5, 400)) {
		const scan = await scanWindow(pid, window_id, signal);
		const state = scan.result.isError ? "ready" : pageState(scan.nodes, hosts);
		const signature = structuralSignature(scan.nodes);
		const elapsed = performance.now() - started;
		const past = elapsed >= pageGraceMs;
		if (state === "ready" || past && (state === "none" || state === "elsewhere" && signature === last)) return present(pid, window_id, scan, {});
		if (elapsed >= pageBudgetMs) return withNotes(present(pid, window_id, scan, {}), ["The page was still loading when this was read. Read the window again before acting on the page."]);
		last = signature;
		progress?.("waiting for the page to load");
		await sleep(wait, undefined, { signal });
	}
}

export async function getWindowAX(pid: number, window_id: number, signal?: AbortSignal, query?: string, role?: SnapshotRole): Promise<CuaResult> {
	return readWindow(pid, window_id, signal, { query, role });
}

export function withNotes(result: CuaResult, notes: string[]): CuaResult {
	if (!notes.length) return result;
	const [first, ...rest] = result.content;
	if (first?.type !== "text") return result;
	const [header, ...body] = first.text.split("\n");
	const details = { ...result.details, notes };
	return {
		...result, details, ...(result.structuredContent && { structuredContent: details }),
		content: [{ type: "text", text: [header, ...notes.map((note) => `ℹ ${note}`), ...body].join("\n") }, ...rest],
	};
}

function rank(w: WindowInfo): number {
	// WindowServer also reports tiny overlays and untitled strips above browser windows.
	const area = w.bounds ? w.bounds.width * w.bounds.height : 0;
	return Number(!!w.title?.trim()) * 8 + Number(!!w.is_on_screen) * 4 + Number(w.on_current_space !== false) * 2 + Number(area > 40_000);
}

export async function launchWithAX(args: Record<string, unknown>, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => launchWithAXInner(args, signal, progress));
	return attachTimings(value, timings);
}

async function launchWithAXInner(args: Record<string, unknown>, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { arguments: additional_arguments, ...rest } = args;
	progress?.(`launching ${typeof args.bundle_id === "string" ? args.bundle_id : typeof args.name === "string" ? args.name : "app"}`);
	const launch = await callTool("launch_app", { ...rest, additional_arguments }, { signal, timeout: 15_000 });
	const pid = launch.details.pid;
	if (launch.isError || typeof pid !== "number") return launch;
	let windows = windowsFor(launch.details, pid);
	let window_id: number | undefined;
	try {
		// Cold starts can return before WindowServer exposes the first window.
		for (const delay of [0, 30, 80, 150]) {
			if (windows.length) break;
			if (delay) await sleep(delay, undefined, { signal });
			progress?.("waiting for the first window");
			const listed = await callTool("list_windows", { pid }, { signal });
			if (listed.isError) throw new Error(listed.content.find((part) => part.type === "text")?.text);
			windows = windowsFor(listed.details, pid);
		}
		const selected = [...windows].sort((a, b) => rank(b) - rank(a) || (b.z_index ?? 0) - (a.z_index ?? 0))[0];
		if (!selected) throw new Error("No window available yet. Use cua_list_windows before acting.");
		window_id = selected.window_id;
		progress?.("reading window");
		const hosts = pageHosts(args.urls);
		const ax = hosts.length ? await readPage(pid, window_id, hosts, signal, progress) : await getWindowAX(pid, window_id, signal);
		if (ax.isError) throw new Error(ax.content.find((part) => part.type === "text")?.text);
		// Keep the snapshot identity and Space metadata of the read, not only the launch reply.
		const { snapshot_id, ui_tree_revision, on_current_space, off_space_staleness } = ax.details;
		const result = withNotes(axResult(launch, String(ax.details.tree_markdown), {
			pid, window_id, windows, snapshot_id, ui_tree_revision, on_current_space, off_space_staleness, ax_role: "live",
		}), Array.isArray(ax.details.notes) ? ax.details.notes as string[] : []);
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
