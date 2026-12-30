import { setTimeout as sleep } from "node:timers/promises";
import { callTool, type CuaResult } from "./client.js";
import { DEFAULT_SESSION as session } from "./protocol.js";
import { beginVisual, discardVisual, foregroundPolicy, guardDelivery, userIdle } from "./escalate.js";
import type { Progress } from "./progress.js";
import { validRegion, type Region } from "./region.js";
import { unsupported } from "./steps.js";
import { isRecording } from "./trajectory.js";
import { isUnverified, knownOffSpace, markUnverified, onClear, reconcileBlock, settleReads, windowsFor, withSettled } from "./windows.js";

type Args = Record<string, unknown>;
type Rect = Region;

export function refuse(text: string): CuaResult {
	return { content: [{ type: "text", text }], details: { error: text, dispatched: false }, isError: true };
}

function reply(text: string, details: Args): CuaResult {
	return { content: [{ type: "text", text }], details, structuredContent: details };
}

function rectOf(value: unknown): Rect | undefined {
	if (typeof value !== "object" || !value) return;
	const { x, y, width, height } = value as Args;
	return [x, y, width, height].every((part) => typeof part === "number" && Number.isFinite(part)) ? { x, y, width, height } as Rect : undefined;
}

const menuSend = /^(?:send|post|publish|submit)\b/i;

export async function invokeMenu(params: { pid: number; window_id: number; path: string[]; delivery_mode?: "background" | "foreground" }, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { pid, window_id, path, delivery_mode } = params;
	if (isRecording()) return refuse("Stop the recording before cua_invoke_menu: a menu command has no recorded control to replay.");
	const blocked = reconcileBlock(pid);
	if (blocked) return refuse(blocked);
	if (menuSend.test(path.at(-1)!.trim())) return refuse("Blocked: a menu command cannot send, post or submit. Read the window and use its Send control, so the duplicate-send check applies.");
	if (delivery_mode !== "foreground") {
		const policy = foregroundPolicy();
		if (policy !== "idle") return refuse("Not sent: a menu command can bring the app forward for a moment, and PI_CUA_FOREGROUND does not allow that without the user. Ask the user, then pass delivery_mode:\"foreground\".");
		progress?.("waiting until the user is idle");
		if (!await userIdle(signal)) return refuse("Not sent: a menu command can bring the app forward for a moment, and the user is using the keyboard or mouse. Tell the user, or try once more later.");
		discardVisual();
	} else {
		const interrupted = await guardDelivery([params], signal);
		if (interrupted) return refuse(interrupted);
	}
	progress?.(`choosing ${path.join(" > ")}`);
	let result: CuaResult;
	try {
		result = await callTool("invoke_menu", { pid, window_id, path, ...(delivery_mode && { delivery_mode }) }, { signal, timeout: 20_000 });
	} catch (error) {
		signal?.throwIfAborted();
		markUnverified(pid, "invoke_menu", knownOffSpace(pid), { reason: "lost" });
		throw error;
	}
	if (result.isError) return unsupported(result, "invoke_menu") ?? result;
	markUnverified(pid, "invoke_menu", knownOffSpace(pid));
	const read = await settleReads(pid, window_id, signal, progress);
	return withSettled(result, read, [`Chose ${path.join(" > ")}. If it opened another window, find it with cua_list_windows.`]);
}

export async function findText(params: { pid: number; window_id: number; query?: string; region?: Region; min_confidence?: number }, signal?: AbortSignal): Promise<CuaResult> {
	const { pid, window_id, query, region: area, min_confidence = 0.4 } = params;
	if (area !== undefined && !validRegion(area)) return refuse("Invalid window pixel region.");
	const finish = beginVisual(pid, window_id);
	const shot = await callTool("get_window_state", { pid, window_id, include_accessibility_tree: false, session }, { signal, timeout: 15_000, raw: true });
	if (shot.isError) return shot;
	const capture_id = shot.details.capture_id;
	if (typeof capture_id !== "string") return refuse("The driver returned no capture for this window. Use cua_screenshot.");
	const parsed = await callTool("parse_visual_regions", { capture_id, options: { kinds: ["text"], min_confidence }, session }, { signal, timeout: 30_000, raw: true });
	if (parsed.isError || !Array.isArray(parsed.details.regions)) {
		const old = unsupported(parsed, "parse_visual_regions");
		if (old) return old;
		const part = parsed.content.find((item) => item.type === "text");
		const why = `${String(parsed.details.code ?? "")} ${part?.type === "text" ? part.text : ""}`.trim();
		return refuse(/not_installed/.test(why)
			? "Text recognition needs cua-driver's optional perception extension, which is not installed. Do not install it yourself: tell the user (its icon model is AGPL-3.0), and use cua_screenshot meanwhile."
			: `Text recognition failed: ${why.slice(0, 300) || "no regions returned"}. Use cua_screenshot.`);
	}
	const needles = (query ?? "").toLowerCase().split("|").map((part) => part.trim()).filter(Boolean);
	const found = (parsed.details.regions as Args[]).flatMap((region) => {
		const rect = rectOf(region.bounds) ?? rectOf(region.rect) ?? rectOf(region);
		const text = [region.text, region.label, region.content].find((part): part is string => typeof part === "string" && !!part.trim());
		if (!rect || rect.width <= 0 || rect.height <= 0 || !text || needles.length && !needles.some((needle) => text.toLowerCase().includes(needle))) return [];
		if (area && (rect.x < area.x || rect.y < area.y || rect.x + rect.width > area.x + area.width || rect.y + rect.height > area.y + area.height)) return [];
		return [{ text: text.replace(/\s+/g, " ").trim().slice(0, 240), x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) }];
	});
	const shown = found.slice(0, 64);
	const head = shown.length
		? `Text on screen with its centre in window pixels. To click one, pass its x and y with capture_id:"${capture_id}" and session:"${session}" to cua_click, once, then look again.`
		: `No recognised text${query ? ` matches "${query}"` : ""}.`;
	const cut = found.length > shown.length ? [`[${found.length - shown.length} more. Use query to narrow the result.]`] : [];
	if (shown.length) finish(capture_id);
	return reply([head, ...shown.map(({ text, x, y }) => `${JSON.stringify(text)} x=${x} y=${y}`), ...cut].join("\n"), { pid, window_id, capture_id, session, regions: shown, total: found.length });
}

let display: number | undefined;
// The daemon owns restoration. Keep only the original frames needed to check its work.
const parked = new Map<string, { pid: number; window_id: number; original: Rect }>();
onClear(() => {
	display = undefined;
	parked.clear();
});

function windowBounds(windows: Args, pid: number, windowId: number): Rect | undefined {
	const bounds = rectOf(windowsFor(windows, pid).find((item) => item.window_id === windowId)?.bounds);
	return bounds && bounds.width > 0 && bounds.height > 0 ? bounds : undefined;
}

const frameTolerance = 2; // Match the driver's WindowServer readback, in points.
function sameBounds(a: Rect, b: Rect): boolean {
	return (["x", "y", "width", "height"] as const).every((key) => Math.abs(a[key] - b[key]) <= frameTolerance);
}

function withinDisplay(frame: Rect, area: Rect): boolean {
	return frame.x >= area.x && frame.y >= area.y && frame.x + frame.width <= area.x + area.width
		&& frame.y + frame.height <= area.y + area.height;
}

function unconfirmed(text: string, details: Args): CuaResult {
	return { ...reply(text, { ...details, effect: "unverifiable" }), isError: true };
}

const margin = 24;

export function fitFrame(area: Rect, window: { width: number; height: number }): Rect {
	return {
		x: area.x + margin, y: area.y + margin,
		width: Math.min(window.width, area.width - 2 * margin), height: Math.min(window.height, area.height - 2 * margin),
	};
}

const size = { width: 1920, height: 1080 };
const usable = (area: Rect | undefined) => area && area.width >= 640 && area.height >= 480 ? area : undefined;

async function displayArea(id: number, signal?: AbortSignal): Promise<Rect | undefined> {
	const listed = await callTool("agent_display", { action: "list", session }, { signal });
	return usable(rectOf(Array.isArray(listed.details.displays) ? (listed.details.displays as Args[]).find((item) => item.display_id === id) : undefined));
}

async function settledArea(id: number, signal?: AbortSignal): Promise<Rect | undefined> {
	let last: Rect | undefined;
	for (let tries = 0; tries < 12; tries++) {
		const area = await displayArea(id, signal);
		if (area && last && area.x === last.x && area.y === last.y && area.width === last.width && area.height === last.height) return area;
		last = area;
		await sleep(150, undefined, { signal });
	}
}

async function agentDisplay(signal?: AbortSignal): Promise<{ area?: Rect; created: boolean; error?: CuaResult }> {
	if (display !== undefined) {
		const area = await displayArea(display, signal);
		if (area) return { area, created: false };
		return { created: false, error: refuse("Could not verify the existing agent display. Close it before moving another window.") };
	}
	const made = await callTool("agent_display", { action: "create", name: "Pi Agent", ...size, session }, { signal, timeout: 15_000 });
	if (made.isError) return { created: false, error: unsupported(made, "agent_display") ?? made };
	const source = (typeof made.details.display === "object" && made.details.display ? made.details.display : made.details) as Args;
	if (typeof source.display_id === "number") display = source.display_id;
	const area = display === undefined ? undefined : await settledArea(display, signal);
	return area ? { area, created: true } : { created: display !== undefined, error: refuse("The driver made no usable agent display, so the window was not moved.") };
}

export async function closeAgentScreen(signal?: AbortSignal): Promise<CuaResult> {
	if (display === undefined) return reply("No agent screen is open.", { open: false });
	const result = await callTool("agent_display", { action: "remove", display_id: display, session }, { signal, timeout: 15_000 });
	if (result.isError) return result;
	display = undefined;
	const tracked = [...parked.values()];
	parked.clear();
	const reads = new Map<number, CuaResult | undefined>();
	const notVerified = [];
	for (const { pid, window_id, original } of tracked) {
		if (!reads.has(pid)) reads.set(pid, await callTool("list_windows", { pid }, { signal }).catch(() => undefined));
		const read = reads.get(pid);
		const bounds = read && !read.isError ? windowBounds(read.details, pid, window_id) : undefined;
		if (!bounds || !sameBounds(bounds, original)) notVerified.push({ pid, window_id });
	}
	if (notVerified.length) {
		return unconfirmed(`Agent screen closed, but the original bounds could not be confirmed for window(s) ${notVerified.map(({ window_id }) => window_id).join(", ")}. Check their positions with cua_list_windows.`, { open: false, unverified_windows: notVerified });
	}
	return reply(tracked.length ? "Agent screen closed. Verified that the tracked windows are back at their original bounds." : "Agent screen closed.", { open: false });
}

export async function agentScreen(params: { action: "move" | "close"; pid?: number; window_id?: number }, signal?: AbortSignal): Promise<CuaResult> {
	const { action, pid, window_id } = params;
	discardVisual();
	if (action === "close") return closeAgentScreen(signal);
	if (pid === undefined || window_id === undefined) return refuse("move needs pid and window_id.");
	const listed = await callTool("list_windows", { pid }, { signal });
	if (listed.isError) return listed;
	const original = windowBounds(listed.details, pid, window_id);
	if (!original) return refuse(`No usable bounds for window ${window_id} of pid ${pid}. Use cua_list_windows.`);
	const { area, created, error } = await agentDisplay(signal);
	if (!area) {
		if (created) await closeAgentScreen(signal).catch(() => undefined);
		return error!;
	}

	const key = `${pid}:${window_id}`;
	const state = { open: true, pid, window_id, display_id: display };
	const placed = () => reply(`Window ${window_id} is on the agent screen. Refresh the window state before further input, and close the agent screen when the task ends.`, { ...state, effect: "confirmed" });
	if (parked.has(key)) {
		if (withinDisplay(original, area)) return placed();
		return refuse(`A move was already attempted for window ${window_id}, but its bounds are not on the agent screen. Close the agent screen before trying again.`);
	}
	// Save the baseline before dispatch: a lost reply can still mean the window moved.
	parked.set(key, { pid, window_id, original });
	const moved = await callTool("set_window_frame", { pid, window_id, ...fitFrame(area, original), session }, { signal, timeout: 15_000 }).catch(() => undefined);
	if (moved && !moved.isError && moved.details.effect === "confirmed" && !isUnverified(moved.details)) return placed();
	const after = await callTool("list_windows", { pid }, { signal }).catch(() => undefined);
	const bounds = after && !after.isError ? windowBounds(after.details, pid, window_id) : undefined;
	if (bounds && withinDisplay(bounds, area)) return placed();
	return unconfirmed(`Could not verify that window ${window_id} moved onto the agent screen. Do not repeat the move. Close the agent screen to let the driver return any parked windows.`, state);
}
