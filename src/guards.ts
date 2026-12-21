import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isUnverified, onClear, readSequence, snapshotOf } from "./windows.js";

type Args = Record<string, unknown>;


interface Composer { windowId: number; label: string }
interface Sent { composer: Composer; value?: string; seq: number }
const typedComposer = new Map<number, Composer>();
const lastSend = new Map<number, Sent>();
const sendKey = /^(?:return|enter|kp_enter|keypad_enter)$/i;
const softModifier = /^(?:shift|option|alt)$/i;
export const sendButton = /^(?:send|send now|send message|post|reply)$/i;

function composerAt(pid: number, windowId: unknown, index: unknown): Composer | undefined {
	if (typeof windowId !== "number" || typeof index !== "number") return;
	const selector = snapshotOf(pid, windowId)?.selectors.get(index);
	const label = selector?.label ?? selector?.title;
	if (selector?.role === "AXTextArea" && label) return { windowId, label };
}

function composerValue(pid: number, composer: Composer): string | undefined {
	const snap = snapshotOf(pid, composer.windowId);
	if (!snap) return;
	for (const [index, selector] of snap.selectors) {
		if (selector.role === "AXTextArea" && (selector.label ?? selector.title) === composer.label) return snap.values.get(index) ?? "";
	}
}

function sendTarget(tool: string, args: Args): Composer | undefined {
	const pid = args.pid;
	if (typeof pid !== "number") return;
	const typed = typedComposer.get(pid);
	const sameWindow = (composer?: Composer) => composer && (args.window_id === undefined || args.window_id === composer.windowId) ? composer : undefined;
	if (tool === "press_key" || tool === "hotkey") {
		const keys = tool === "press_key" ? [args.key] : Array.isArray(args.keys) ? args.keys : [];
		const modifiers = tool === "press_key" ? (Array.isArray(args.modifiers) ? args.modifiers : []) : keys;
		if (!keys.some((key) => typeof key === "string" && sendKey.test(key))) return;
		if (modifiers.some((key) => typeof key === "string" && softModifier.test(key))) return;
		return composerAt(pid, args.window_id, args.element_index) ?? sameWindow(typed);
	}
	if (tool === "click" && typeof args.window_id === "number" && typeof args.element_index === "number") {
		const selector = snapshotOf(pid, args.window_id)?.selectors.get(args.element_index);
		const label = selector?.title ?? selector?.label;
		if (selector?.role === "AXButton" && label && sendButton.test(label.trim())) return sameWindow(typed) ?? { windowId: args.window_id, label: "(send button)" };
	}
}

export function wouldSend(tool: string, args: Args): boolean {
	return sendTarget(tool, args) !== undefined;
}

export function sendBlock(tool: string, args: Args): string | undefined {
	const composer = sendTarget(tool, args);
	const pid = args.pid as number;
	const previous = composer && lastSend.get(pid);
	if (!composer || !previous || previous.composer.windowId !== composer.windowId || previous.composer.label !== composer.label) return;
	const head = `Blocked: a send to "${composer.label}" was already made.`;
	const snap = snapshotOf(pid, composer.windowId);
	if (!snap || snap.seq <= previous.seq) return `${head} Read the window first and check whether the message was posted. Never send twice blindly.`;
	const value = composerValue(pid, composer);
	if (value === undefined) return `${head} The latest read does not include that composer: read it (query its label) and check the conversation before sending again.`;
	if (value !== "" && value === previous.value) {
		return `${head} The composer still holds the text that was sent, so the send may not have gone through. Check the conversation for the message; if it is not there, ask the user before sending again.`;
	}
}

export function noteInput(tool: string, args: Args): void {
	const pid = args.pid;
	if (typeof pid !== "number") return;
	if (tool === "type_text" || tool === "set_value") {
		const composer = composerAt(pid, args.window_id, args.element_index);
		if (composer) typedComposer.set(pid, composer);
		return;
	}
	const composer = sendTarget(tool, args);
	if (composer) lastSend.set(pid, { composer, value: composerValue(pid, composer), seq: readSequence() });
}


const clickTools = new Set(["click", "double_click", "right_click"]);
const spentFallbacks = new Map<number, Set<string>>();

function fallbackKey(tool: string, args: Args): string | undefined {
	if (!clickTools.has(tool) || typeof args.pid !== "number") return;
	if (typeof args.x === "number" && typeof args.y === "number") return `${args.window_id ?? "?"}:xy:${Math.round(args.x / 24)},${Math.round(args.y / 24)}`;
	if (args.delivery_mode !== "foreground") return;
	const selector = typeof args.window_id === "number" && typeof args.element_index === "number"
		? snapshotOf(args.pid, args.window_id)?.selectors.get(args.element_index) : undefined;
	return `${args.window_id ?? "?"}:ax:${selector ? `${selector.role}:${selector.title ?? selector.label ?? selector.identifier}` : args.element_index}`;
}

export function fallbackBlock(tool: string, args: Args): string | undefined {
	const key = fallbackKey(tool, args);
	if (key && spentFallbacks.get(args.pid as number)?.has(key)) {
		return "Blocked: a foreground or pixel click on this target was already tried and the driver could not confirm it. Do not escalate again: check the window title or content, then stop and ask the user.";
	}
}

export function noteFallback(tool: string, args: Args, details: Args): void {
	const key = fallbackKey(tool, args);
	if (!key || !isUnverified(details)) return;
	const pid = args.pid as number;
	spentFallbacks.set(pid, (spentFallbacks.get(pid) ?? new Set()).add(key));
}

onClear(() => {
	typedComposer.clear();
	lastSend.clear();
	spentFallbacks.clear();
});


const readOnlyCli = new Set(["list_apps", "list_windows", "get_config", "check_permissions", "get_screen_size", "get_recording_state",
	"get_cursor_position", "get_agent_cursor_state"]);

export function cliBypass(command: string): string | undefined {
	if (process.env.PI_CUA_ALLOW_CLI === "1" || !/cua-driver/.test(command) || !/\bcall\b/.test(command)) return;
	const tools = [...command.matchAll(/\bcall\b["'\s,]+["']?([a-z$][\w$]*)/g)].map((match) => match[1]);
	if (tools.every((tool) => readOnlyCli.has(tool))) return;
	return "Blocked: GUI input and window reads go through the cua_* tools, not the cua-driver CLI. The CLI skips the extension's unverified-input, duplicate-send and fallback guards, and its get_window_state captures a screenshot. " +
		"If a cua_* tool refused, follow its message (read the window, or stop and ask the user).";
}


export async function shadowingSkills(cwd: string, ownSkill?: string, home = homedir()): Promise<string[]> {
	const dirs = [join(home, ".pi", "agent", "skills"), join(home, ".agents", "skills"), join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills")];
	const own = ownSkill && await realpath(ownSkill).catch(() => ownSkill);
	const seen = new Set<string>();
	const warnings: string[] = [];
	for (const dir of dirs) {
		const entries = await readdir(dir).catch(() => [] as string[]);
		for (const entry of entries) {
			const path = join(dir, entry, "SKILL.md");
			const text = await readFile(path, "utf8").catch(() => undefined);
			const name = text && /^---\s*\n[\s\S]*?^name:\s*["']?([\w.-]+)/m.exec(text)?.[1];
			if (name !== "cua-driver" && name !== "pi-cua-driver") continue;
			const real = await realpath(path).catch(() => path);
			if (real === own || seen.has(real)) continue;
			seen.add(real);
			warnings.push(name === "cua-driver"
				? `${path} is cua-driver's own skill (raw CLI and MCP tool names). In Pi use /skill:pi-cua-driver: the raw CLI skips this extension's guards and AX-only reads.`
				: `${path} is another "pi-cua-driver" skill and can shadow this package's skill.`);
		}
	}
	return warnings;
}
