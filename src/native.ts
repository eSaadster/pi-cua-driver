import { setTimeout as sleep } from "node:timers/promises";
import { callTool, type CuaResult } from "./client.js";
import { DEFAULT_SESSION as session } from "./protocol.js";
import { foregroundPolicy, userIdle } from "./escalate.js";
import type { Progress } from "./progress.js";
import { unsupported } from "./steps.js";
import { isRecording } from "./trajectory.js";
import { knownOffSpace, markUnverified, onClear, reconcileBlock, settleReads, windowsFor, withSettled } from "./windows.js";

type Args = Record<string, unknown>;
interface Rect { x: number; y: number; width: number; height: number }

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

export async function findText(params: { pid: number; window_id: number; query?: string; min_confidence?: number }, signal?: AbortSignal): Promise<CuaResult> {
	const { pid, window_id, query, min_confidence = 0.4 } = params;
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
		if (!rect || !text || needles.length && !needles.some((needle) => text.toLowerCase().includes(needle))) return [];
		return [{ text: text.replace(/\s+/g, " ").trim().slice(0, 240), x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) }];
	});
	const shown = found.slice(0, 64);
	const head = shown.length
		? `Text on screen with its centre in window pixels. To click one, pass its x and y with capture_id:"${capture_id}" and session:"${session}" to cua_click, once, then look again.`
		: `No recognised text${query ? ` matches "${query}"` : ""}.`;
	const cut = found.length > shown.length ? [`[${found.length - shown.length} more. Use query to narrow the result.]`] : [];
	return reply([head, ...shown.map(({ text, x, y }) => `${JSON.stringify(text)} x=${x} y=${y}`), ...cut].join("\n"), { pid, window_id, capture_id, session, regions: shown, total: found.length });
}

let display: number | undefined;
onClear(() => {
	display = undefined;
});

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
		display = undefined;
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
	return reply("Agent screen closed. The driver moved its windows back; check their position with cua_list_windows if it matters.", { open: false });
}

export async function agentScreen(params: { action: "move" | "close"; pid?: number; window_id?: number }, signal?: AbortSignal): Promise<CuaResult> {
	const { action, pid, window_id } = params;
	if (action === "close") return closeAgentScreen(signal);
	if (pid === undefined || window_id === undefined) return refuse("move needs pid and window_id.");
	const listed = await callTool("list_windows", { pid }, { signal });
	if (listed.isError) return listed;
	const window = windowsFor(listed.details, pid).find((item) => item.window_id === window_id);
	if (!window?.bounds) return refuse(`Window ${window_id} of pid ${pid} was not found. Use cua_list_windows.`);
	const { area, created, error } = await agentDisplay(signal);
	let failed = error;
	if (area) {
		const moved = await callTool("set_window_frame", { pid, window_id, ...fitFrame(area, window.bounds), session }, { signal, timeout: 15_000 });
		if (!moved.isError) return reply(`Window ${window_id} is on the agent screen, off the user's displays. Its element indices are unchanged; pixel positions are not. Close the agent screen when the task ends.`, { open: true, pid, window_id, display_id: display });
		failed = moved;
	}
	if (created) await closeAgentScreen(signal).catch(() => undefined);
	return failed!;
}
