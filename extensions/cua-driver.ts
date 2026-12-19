import { defineTool, type ExtensionAPI, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { runBatch } from "../src/batch.js";
import { callTool, validateSetup, type PermissionStatus } from "../src/client.js";
import { clearSnapshots, getWindowAX, launchWithAX, readWindow } from "../src/windows.js";
import { closeDaemonConnection } from "../src/daemon.js";
import { compactContext } from "../src/context.js";
import { executeGoal } from "../src/goal.js";
import { runSteps, verifyState } from "../src/steps.js";
import { maxCandidates } from "../src/decision.js";
import { discardRecording, performAction, replay, replayLegacy, runSkill, setRecording } from "../src/trajectory.js";
import { cliBypass, shadowingSkills } from "../src/guards.js";
import { fileURLToPath } from "node:url";

function ownSkillPath(): string | undefined {
	try {
		return fileURLToPath(new URL("../skills/pi-cua-driver/SKILL.md", import.meta.url));
	} catch {
		return undefined;
	}
}

function formatPermissions(p: PermissionStatus) {
	return `Accessibility: ${p.accessibility ? "✅ granted" : "❌ not granted"}\nScreen Recording: ${p.screenRecording ? "✅ granted" : "❌ not granted"}`;
}

// Common parameter schemas
const PidParam = Type.Number({ description: "Target process ID" });
const WindowIdParam = Type.Number({ description: "Window ID from launch_app or list_windows" });
const OptionalPid = Type.Optional(PidParam);
const OptionalQuery = Type.Optional(Type.String({ description: "Filter compact AX rows by case-insensitive substring before truncation" }));
const OptionalWindowId = Type.Optional(WindowIdParam);
const OptionalElementIndex = Type.Optional(Type.Number({ description: "Element index from last get_window_state snapshot" }));
const OptionalX = Type.Optional(Type.Number({ description: "X coordinate in window-local screenshot pixels" }));
const OptionalY = Type.Optional(Type.Number({ description: "Y coordinate in window-local screenshot pixels" }));
const OptionalSession = Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Short public session label. Repeat it on every call of one task." }));
const OptionalDelivery = Type.Optional(Type.Union([Type.Literal("background"), Type.Literal("foreground")], {
	description: "background (default) never takes focus. foreground brings the window forward and sends real input: only when the user allowed it and the driver refused background delivery.",
}));
const OptionalSnapshotId = Type.Optional(Type.String({ pattern: "^s[0-9a-f]{8}$", description: "snapshot_id the element_index came from. Refused if that snapshot is no longer live." }));
const ReadParams = {
	since: Type.Optional(Type.String({ minLength: 1, description: "\"latest\" or an earlier snapshot_id of this window: return only what changed. Use it for re-reads after acting." })),
	max_elements: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Cap on AX nodes walked (driver default 250)" })),
	max_depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 64, description: "Cap on AX walk depth" })),
	view: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("actionable")], { description: "Display view: full (default tree order) or actionable (controls only, goal-ranked; static text omitted unless requested or query names it)." })),
	goal: Type.Optional(Type.String({ maxLength: 400, description: "Short intent used only to order actionable controls in the display; never sent to a model." })),
	include_static_text: Type.Optional(Type.Boolean({ description: "Include static-text rows in the actionable view. Default false unless query is set; full view includes them by default." })),
	session: OptionalSession,
};

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const cuaLaunchApp = defineTool({
	name: "cua_launch_app",
	label: "CUA Launch App",
	description:
		"Launch an app in the background by bundle_id or name. Returns pid, windows, selected window_id and an initial AX tree in one call.",
	promptSnippet: "Launch a macOS app by bundle_id in the background without stealing focus",
	promptGuidelines: [
		"Use cua_launch_app to start apps — it never steals focus or activates the target.",
		"Prefer bundle_id over name (e.g. 'com.apple.finder' not 'Finder').",
		"Use the returned window_id and AX indices immediately. Read again only for a different window, a missing tree or a changed layout.",
		"For browsers, pass urls to open each in a new window: cua_launch_app({bundle_id, urls: ['https://...']}).",
		"Never use 'open -a' or osascript to launch apps — they steal focus. Always use cua_launch_app.",
	],
	parameters: Type.Object({
		bundle_id: Type.Optional(Type.String({ description: "App bundle identifier, e.g. com.apple.finder" })),
		name: Type.Optional(Type.String({ description: "App name (fallback if bundle_id unknown)" })),
		urls: Type.Optional(Type.Array(Type.String(), { description: "URLs to open in the app" })),
		arguments: Type.Optional(Type.Array(Type.String(), { description: "Arguments to pass to the app" })),
	}),
	async execute(_id, params, signal) {
		return launchWithAX(params, signal);
	},
});

const cuaListApps = defineTool({
	name: "cua_list_apps",
	label: "CUA List Apps",
	description: "List running and/or installed applications. Use for discovery, not as part of the action loop.",
	promptSnippet: "List running/installed macOS apps",
	promptGuidelines: [
		"Use cua_list_apps for app-level discovery (what's running, what's installed, what's frontmost).",
		"For the action loop, prefer cua_launch_app which returns pid directly — skip cua_list_apps.",
	],
	parameters: Type.Object({
		filter: Type.Optional(Type.String({ description: "Optional case-insensitive substring of the app name or bundle_id" })),
	}),
	async execute(_id, params, signal) {
		const result = await callTool("list_apps", {}, { signal });
		const needle = params.filter?.trim().toLowerCase();
		const apps = result.details.apps;
		if (!needle || result.isError || !Array.isArray(apps)) return result;
		const matches = apps.filter((app) => [app?.name, app?.bundle_id].some((field) => typeof field === "string" && field.toLowerCase().includes(needle)));
		const details = { ...result.details, apps: matches, filter: params.filter, unfiltered_count: apps.length };
		const note = matches.length ? "" : `\nNo app name or bundle_id contains "${params.filter}" (${apps.length} apps listed without the filter).`;
		return { ...result, details, structuredContent: details, content: [{ type: "text", text: JSON.stringify({ apps: matches }) + note }] };
	},
});

const cuaListWindows = defineTool({
	name: "cua_list_windows",
	label: "CUA List Windows",
	description: "List windows for a given pid. Returns window_id, title, bounds, z_index, is_on_screen, on_current_space.",
	promptSnippet: "List windows for a macOS app by pid",
	promptGuidelines: [
		"Use cua_list_windows to enumerate a pid's windows when you need to pick a specific one.",
		"Often unnecessary — cua_launch_app already returns a windows array.",
	],
	parameters: Type.Object({
		pid: PidParam,
	}),
	async execute(_id, params, signal) {
		return await callTool("list_windows", params, { signal });
	},
});

const cuaGetWindowState = defineTool({
	name: "cua_get_window_state",
	label: "CUA Get Window State",
	description: "Snapshot a window. Defaults to AX only; mode 'ax' populates element_index without a screenshot.",
	promptSnippet: "Read window state, AX only by default",
	promptGuidelines: [
		"Use the launch snapshot first. Otherwise use cua_get_accessibility_tree or cua_get_window_state in ax mode. Verify each action or stable batch with AX.",
		"A new snapshot replaces element indices for this pid and window_id. Refresh after navigation or layout changes.",
		"Follow the pi-cua-driver skill. A skill named cua-driver documents the raw driver CLI, which bypasses this extension's guards: do not call cua-driver from bash.",
		"A read never proves that an input worked: compare it with the change the input should make (window title, selected row, field value).",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		mode: Type.Optional(Type.Union([Type.Literal("ax"), Type.Literal("som"), Type.Literal("vision")], { default: "ax" })),
		query: OptionalQuery,
		image_out: Type.Optional(Type.String({ description: "Path to save an explicitly requested image" })),
		...ReadParams,
	}),
	async execute(_id, params, signal) {
		const { pid, window_id, mode = "ax", image_out, query, since, max_elements, max_depth, session, view, goal, include_static_text } = params;
		if (mode !== "vision") return readWindow(pid, window_id, signal, { mode, image_out, query, since, max_elements, max_depth, session, view, goal, includeStaticText: include_static_text });
		return callTool("get_window_state", { pid, window_id, capture_mode: mode, screenshot_out_file: image_out }, { signal, raw: true });
	},
});

const cuaGetAccessibilityTree = defineTool({
	name: "cua_get_accessibility_tree",
	label: "CUA Get Accessibility Tree",
	description: "Read a window's AX tree and populate element_index without taking a screenshot.",
	promptSnippet: "Start window inspection here: AX tree and clickable indices, no image",
	promptGuidelines: ["Retry an empty Chromium or Electron AX tree once before falling back to pixels."],
	parameters: Type.Object({ pid: PidParam, window_id: WindowIdParam, query: OptionalQuery, ...ReadParams }),
	async execute(_id, params, signal) {
		const { pid, window_id, query, since, max_elements, max_depth, session, view, goal, include_static_text } = params;
		return readWindow(pid, window_id, signal, { query, since, max_elements, max_depth, session, view, goal, includeStaticText: include_static_text });
	},
});

const cuaScreenshot = defineTool({
	name: "cua_screenshot",
	label: "CUA Screenshot",
	description: "Capture a window PNG only when the target AX tree is empty (canvas or custom WebView).",
	promptSnippet: "Fallback for an empty AX tree only",
	promptGuidelines: ["Never start with a screenshot, vision or SoM. Use cua_screenshot only if the AX tree stays empty."],
	parameters: Type.Object({ pid: PidParam, window_id: WindowIdParam }),
	async execute(_id, params, signal) {
		return callTool("get_window_state", { ...params, capture_mode: "vision" }, { signal, timeout: 15_000, raw: true });
	},
});

const cuaClick = defineTool({
	name: "cua_click",
	label: "CUA Click",
	description: "Click by element_index (preferred, AX-dispatched) or pixel coordinates (fallback for canvas/WebView). Works on backgrounded windows.",
	promptSnippet: "Click by element_index or pixel coordinates in a window",
	promptGuidelines: [
		"Use element_index whenever available, from the latest AX read for the same pid and window_id.",
		"Only use window-local pixels from cua_screenshot when the AX tree is empty.",
		"In web apps (Slack, Chrome) an AX press on a sidebar AXRow may only select it. Check the window title after the press; if it is unchanged, do not press again: ask the user before one foreground or pixel fallback.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: Type.Optional(Type.Number({ description: "Window ID (required with element_index)" })),
		element_index: Type.Optional(Type.Number({ description: "Element index from last snapshot" })),
		x: OptionalX,
		y: OptionalY,
		action: Type.Optional(Type.String({ description: "AX action override, e.g. 'pick' for AXMenuBarItem", default: "press" })),
		count: Type.Optional(Type.Number({ description: "Click count (1=single, 2=double)", default: 1 })),
		modifier: Type.Optional(Type.Array(Type.String(), { description: "Modifier keys: cmd, shift, option, ctrl" })),
		snapshot_id: OptionalSnapshotId,
		delivery_mode: OptionalDelivery,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("click", params, { signal });
	},
});

const cuaRightClick = defineTool({
	name: "cua_right_click",
	label: "CUA Right Click",
	description: "Right-click by element_index or pixel coordinates. For Chromium web content, use element_index (pixel right-click coerces to left).",
	promptSnippet: "Right-click by element_index or pixel coordinates",
	promptGuidelines: [
		"On Chromium web content, pixel right-click coerces to left — use element_index instead.",
		"For AX-addressable targets, prefer element_index: cua_right_click({pid, window_id, element_index}).",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
		x: OptionalX,
		y: OptionalY,
		modifier: Type.Optional(Type.Array(Type.String())),
		snapshot_id: OptionalSnapshotId,
		delivery_mode: OptionalDelivery,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("right_click", params, { signal });
	},
});

const cuaDoubleClick = defineTool({
	name: "cua_double_click",
	label: "CUA Double Click",
	description: "Double-click by element_index or pixel coordinates. Uses AXOpen when advertised (Finder items), else pixel double-click.",
	promptSnippet: "Double-click by element_index or pixel coordinates",
	promptGuidelines: [
		"Use cua_double_click for opening files, selecting rows, or controls that need a double-click.",
		"On Finder items, AXOpen is used automatically when advertised.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
		x: OptionalX,
		y: OptionalY,
		modifier: Type.Optional(Type.Array(Type.String())),
		snapshot_id: OptionalSnapshotId,
		delivery_mode: OptionalDelivery,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("double_click", params, { signal });
	},
});

const cuaTypeText = defineTool({
	name: "cua_type_text",
	label: "CUA Type Text",
	description: "Type text into a focused or element_index-targeted input. Uses AXSelectedText for standard controls and falls back to keystrokes in some apps.",
	promptSnippet: "Type text into a focused or element_index-targeted input",
	promptGuidelines: [
		"Use cua_type_text for standard text input fields.",
		"Use cua_type_text_chars only when Unicode input or keystroke simulation strictly requires it.",
		"For replacing an entire field value, use cua_set_value instead.",
		"AX text writes do not reach terminal emulators such as Ghostty, Terminal, iTerm, cmux or Warp, or other custom-drawn editors. The driver can report success and still type nothing. Check with cua_screenshot and prefer the app's CLI for terminals.",
	],
	parameters: Type.Object({
		pid: PidParam,
		text: Type.String({ description: "Text to type" }),
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
		delay_ms: Type.Optional(Type.Integer({ description: "Inter-key delay for the driver's synthesized-keystroke fallback, 0-200 ms. Leave unset to use the driver's default (30 ms).", minimum: 0, maximum: 200 })),
		x: Type.Optional(Type.Number({ description: "Pixel x of the field, only when it is missing from the AX tree" })),
		y: Type.Optional(Type.Number({ description: "Pixel y of the field, only when it is missing from the AX tree" })),
		snapshot_id: OptionalSnapshotId,
		delivery_mode: OptionalDelivery,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("type_text", params, { signal });
	},
});

const cuaTypeTextChars = defineTool({
	name: "cua_type_text_chars",
	label: "CUA Type Text Chars",
	description: "Compatibility input for Unicode or keystroke fallback. Current drivers choose the fallback automatically.",
	promptSnippet: "Unicode or keystroke fallback only; prefer cua_set_value or cua_type_text",
	promptGuidelines: [
		"This is the same type_text driver call as cua_type_text, with an explicit inter-key delay for the synthesized-keystroke fallback.",
		"A success reply only means the driver made the call. Terminals and custom-drawn editors can ignore it; verify with cua_screenshot.",
	],
	parameters: Type.Object({
		pid: PidParam,
		text: Type.String({ description: "Text to type (Unicode-safe)" }),
		delay_ms: Type.Optional(Type.Integer({ description: "Inter-key delay in ms for the synthesized-keystroke fallback. Leave unset to use the driver's default (30 ms).", minimum: 0, maximum: 200 })),
	}),
	async execute(_id, params, signal) {
		return performAction("type_text", params, { signal, timeout: 60_000 });
	},
});

const cuaSetValue = defineTool({
	name: "cua_set_value",
	label: "CUA Set Value",
	description: "Set a field, slider, or stepper value directly via AX. Use for keyboard-commit workarounds on minimized windows.",
	promptSnippet: "Set a control value directly via AX — sliders, text fields, steppers",
	promptGuidelines: [
		"Use cua_set_value to write an entire field value at once (no cursor movement).",
		"Preferred over cua_press_key Return/Space on minimized windows (keyboard commits silently no-op on minimized).",
		"Works on sliders, steppers, text fields, checkboxes.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		element_index: Type.Number({ description: "Element index of the target control" }),
		value: Type.String({ description: "Value to set" }),
		snapshot_id: OptionalSnapshotId,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("set_value", params, { signal });
	},
});

const cuaPressKey = defineTool({
	name: "cua_press_key",
	label: "CUA Press Key",
	description: "Press a key with optional focus change. Set element_index to focus an element first, or omit to send to pid's current focus.",
	promptSnippet: "Press a key — optionally focus an element first",
	promptGuidelines: [
		"Use cua_press_key for single keys or key+modifier combos.",
		"Set element_index to focus a specific element before pressing the key.",
		"All keyboard events go to the named pid — never leak to the frontmost app.",
		"For modifier combos (Cmd+C etc.), use cua_hotkey instead.",
	],
	parameters: Type.Object({
		pid: PidParam,
		key: Type.String({ description: "Key to press, e.g. 'return', 'space', 'escape', 'tab'" }),
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
		modifiers: Type.Optional(Type.Array(Type.String(), { description: "Modifiers: cmd, shift, option, ctrl" })),
		x: Type.Optional(Type.Number({ description: "Pixel x to focus first, only when the target is missing from the AX tree" })),
		y: Type.Optional(Type.Number({ description: "Pixel y to focus first, only when the target is missing from the AX tree" })),
		snapshot_id: OptionalSnapshotId,
		delivery_mode: OptionalDelivery,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("press_key", params, { signal });
	},
});

const cuaHotkey = defineTool({
	name: "cua_hotkey",
	label: "CUA Hotkey",
	description: "Send a modifier combo (e.g. Cmd+C, Cmd+S) to a pid. Posted per-pid, not via HID tap.",
	promptSnippet: "Send a keyboard shortcut to a specific app by pid",
	promptGuidelines: [
		"Use cua_hotkey for modifier combos: cua_hotkey({pid, keys: ['cmd', 'c']}).",
		"Posted via CGEvent.postToPid — never leaks to the user's foreground app.",
		"Do NOT use ⌘L for browsers — it steals focus. Use cua_set_value on the omnibox element instead.",
		"Do NOT use tab-switch shortcuts (⌘1-9, ⌘], ⌘[) — they visibly flip tabs even on backgrounded apps.",
	],
	parameters: Type.Object({
		pid: PidParam,
		keys: Type.Array(Type.String(), { description: "Key combo, e.g. ['cmd', 'c'] or ['cmd', 'shift', 's']" }),
		delivery_mode: OptionalDelivery,
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return performAction("hotkey", params, { signal });
	},
});

const cuaScroll = defineTool({
	name: "cua_scroll",
	label: "CUA Scroll",
	description: "Scroll in a window by direction and amount. Synthesizes PageUp/PageDown/arrows via SLEventPostToPid.",
	promptSnippet: "Scroll up/down/left/right in a window",
	promptGuidelines: [
		"Use cua_scroll for scrolling content in a window.",
		"Direction: 'up', 'down', 'left', 'right'. Amount controls magnitude.",
		"By: 'page' (default) or 'pixel' for fine-grained control.",
	],
	parameters: Type.Object({
		pid: PidParam,
		direction: Type.Union([Type.Literal("up"), Type.Literal("down"), Type.Literal("left"), Type.Literal("right")], {
			description: "Scroll direction",
		}),
		amount: Type.Optional(Type.Number({ description: "Scroll amount", default: 1 })),
		by: Type.Optional(Type.Union([Type.Literal("page"), Type.Literal("pixel")], { default: "page" })),
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
	}),
	async execute(_id, params, signal) {
		return performAction("scroll", params, { signal });
	},
});

const cuaMoveCursor = defineTool({
	name: "cua_move_cursor",
	label: "CUA Move Cursor",
	description: "Move the agent cursor to a position. Visual only — does not perform a click.",
	promptSnippet: "Move the agent cursor overlay to a position",
	promptGuidelines: [
		"Use cua_move_cursor to visually indicate a position (for demos).",
		"This moves the overlay cursor, not the real cursor.",
	],
	parameters: Type.Object({
		pid: PidParam,
		x: Type.Number({ description: "X coordinate" }),
		y: Type.Number({ description: "Y coordinate" }),
	}),
	async execute(_id, params, signal) {
		return await callTool("move_cursor", params, { signal });
	},
});

const cuaGetCursorPosition = defineTool({
	name: "cua_get_cursor_position",
	label: "CUA Get Cursor Position",
	description: "Get the current cursor position.",
	promptSnippet: "Get current cursor position",
	promptGuidelines: [],
	parameters: Type.Object({}),
	async execute(_id, _params, signal) {
		return await callTool("get_cursor_position", {}, { signal });
	},
});

const cuaGetScreenSize = defineTool({
	name: "cua_get_screen_size",
	label: "CUA Get Screen Size",
	description: "Get screen dimensions and scale factor.",
	promptSnippet: "Get screen size",
	promptGuidelines: [],
	parameters: Type.Object({}),
	async execute(_id, _params, signal) {
		return await callTool("get_screen_size", {}, { signal });
	},
});

const cuaGetConfig = defineTool({
	name: "cua_get_config",
	label: "CUA Get Config",
	description: "Get the current cua-driver configuration (capture_mode, max_image_dimension, etc.).",
	promptSnippet: "Get cua-driver config",
	promptGuidelines: [
		"Use cua_get_config to check capture_mode when snapshots look wrong.",
	],
	parameters: Type.Object({}),
	async execute(_id, _params, signal) {
		return await callTool("get_config", {}, { signal });
	},
});

const cuaSetConfig = defineTool({
	name: "cua_set_config",
	label: "CUA Set Config",
	description: "Set a cua-driver config value. Key capture_mode supports: 'som' (tree+screenshot), 'ax' (tree only), 'vision' (screenshot only).",
	promptSnippet: "Change cua-driver config — capture_mode, max_image_dimension, etc.",
	promptGuidelines: [
		"Prefer per-call mode 'ax' to changing global capture settings.",
	],
	parameters: Type.Object({
		key: Type.String({ description: "Config key, e.g. 'capture_mode'" }),
		value: Type.Any({ description: "Config value" }),
	}),
	async execute(_id, params, signal) {
		return await callTool("set_config", { [params.key]: params.value }, { signal });
	},
});

const cuaCheckPermissions = defineTool({
	name: "cua_check_permissions",
	label: "CUA Check Permissions",
	description: "Check if Accessibility and Screen Recording permissions are granted for CuaDriver.",
	promptSnippet: "Check macOS Accessibility and Screen Recording permissions",
	promptGuidelines: [
		"Call cua_check_permissions if tools return permission errors.",
		"Both Accessibility and Screen Recording must be granted for the driver to operate.",
	],
	parameters: Type.Object({
		prompt: Type.Optional(Type.Boolean({ description: "Raise system permission dialogs (steals focus!)", default: false })),
	}),
	async execute(_id, params, signal) {
		return await callTool("check_permissions", { prompt: params.prompt ?? false }, { signal });
	},
});

const cuaSetRecording = defineTool({
	name: "cua_set_recording",
	label: "CUA Set Recording",
	executionMode: "sequential",
	description: "Start or stop trajectory recording with explicit permission. Saves inputs, AX data and screenshots.",
	promptSnippet: "Record a new app workflow with permission",
	promptGuidelines: [
		"Offer to save novel multi-step workflows. Only record with explicit consent, never capture secrets, and always stop your recording.",
	],
	parameters: Type.Object({
		enabled: Type.Boolean({ description: "True to start recording, false to stop" }),
		output_dir: Type.Optional(Type.String({ description: "New workflow directory, default: unique directory under ~/.pi/cua-trajectories/" })),
	}),
	async execute(_id, params, signal) {
		return setRecording(params.enabled, params.output_dir, signal);
	},
});

const cuaGetRecordingState = defineTool({
	name: "cua_get_recording_state",
	label: "CUA Get Recording State",
	description: "Check if trajectory recording is active.",
	promptSnippet: "Check recording status",
	promptGuidelines: [],
	parameters: Type.Object({}),
	async execute(_id, _params, signal) {
		return await callTool("get_recording_state", {}, { signal });
	},
});

const cuaReplayTrajectory = defineTool({
	name: "cua_replay_trajectory",
	label: "CUA Replay Trajectory",
	executionMode: "sequential",
	description: "Run a trusted skill.json with fresh AX selectors. Opt into free Zen decisions for missing or ambiguous controls.",
	promptSnippet: "Replay a recorded trajectory",
	promptGuidelines: [
		"Before multi-step GUI tasks check ~/.pi/cua-trajectories/. Replay a trusted matching workflow immediately after verifying targets, inputs and authorization.",
		"Check skill.json first. Replay resolves selectors in the running app. Check partial progress before retrying.",
	],
	parameters: Type.Object({
		path: Type.String({ description: "Path to a trusted trajectory directory containing skill.json" }),
		args: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Values for {{name}} in text or value fields" })),
		legacy: Type.Optional(Type.Boolean({ description: "Only for reviewed native, non-indexed turns with verified original IDs" })),
		smart: Type.Optional(Type.Boolean({ description: "Send candidate control labels to OpenCode Zen when local matching fails. Default false." })),
		delay_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000, default: 0 })),
		speed: Type.Optional(Type.Number({ description: "Legacy speed multiplier relative to 500 ms per turn", exclusiveMinimum: 0 })),
	}),
	async execute(_id, params, signal) {
		const delay_ms = params.delay_ms ?? (params.speed ? Math.min(10000, Math.round(500 / params.speed)) : 0);
		if (params.legacy) {
			if (params.args || params.smart) throw new Error("Legacy recordings do not support arguments or smart replay.");
			return replayLegacy(params.path, delay_ms, validateAction, signal);
		}
		return replay(params.path, params.args ?? {}, delay_ms, validateAction, signal, params.smart);
	},
});

const cuaSetAgentCursorEnabled = defineTool({
	name: "cua_set_agent_cursor_enabled",
	label: "CUA Set Agent Cursor Enabled",
	description: "Toggle the visual agent cursor overlay (triangle pointer that glides to click targets).",
	promptSnippet: "Toggle agent cursor overlay on/off",
	promptGuidelines: [
		"The socket client disables the agent cursor automatically. Enable it only when requested.",
	],
	parameters: Type.Object({
		enabled: Type.Boolean({ description: "Enable or disable the cursor overlay" }),
	}),
	async execute(_id, params, signal) {
		return await callTool("set_agent_cursor_enabled", { ...params, cursor_id: "default" }, { signal });
	},
});

const cuaSetAgentCursorMotion = defineTool({
	name: "cua_set_agent_cursor_motion",
	label: "CUA Set Agent Cursor Motion",
	description: "Configure cursor animation parameters (start_handle, end_handle, arc_size, arc_flow, spring).",
	promptSnippet: "Tune agent cursor animation parameters",
	promptGuidelines: [],
	parameters: Type.Object({
		start_handle: Type.Optional(Type.Number()),
		end_handle: Type.Optional(Type.Number()),
		arc_size: Type.Optional(Type.Number()),
		arc_flow: Type.Optional(Type.Number()),
		spring: Type.Optional(Type.Number()),
		glide_duration_ms: Type.Optional(Type.Number({ minimum: 50, maximum: 5000 })),
		dwell_after_click_ms: Type.Optional(Type.Number({ minimum: 0, maximum: 5000 })),
	}),
	async execute(_id, params, signal) {
		return await callTool("set_agent_cursor_motion", { ...params, cursor_id: "default" }, { signal });
	},
});

const cuaGetAgentCursorState = defineTool({
	name: "cua_get_agent_cursor_state",
	label: "CUA Get Agent Cursor State",
	description: "Get the current agent cursor overlay state.",
	promptSnippet: "Get agent cursor overlay state",
	promptGuidelines: [],
	parameters: Type.Object({}),
	async execute(_id, _params, signal) {
		return await callTool("get_agent_cursor_state", { cursor_id: "default" }, { signal });
	},
});

const cuaZoom = defineTool({
	name: "cua_zoom",
	label: "CUA Zoom",
	description: "Zoom in/out on a screen region.",
	promptSnippet: "Zoom in/out on a screen region",
	promptGuidelines: [],
	parameters: Type.Object({
		pid: OptionalPid,
		x: Type.Optional(Type.Number()),
		y: Type.Optional(Type.Number()),
		scale: Type.Optional(Type.Number({ description: "Zoom scale factor" })),
	}),
	async execute(_id, params, signal) {
		return await callTool("zoom", params, { signal });
	},
});

// ---------------------------------------------------------------------------
// Batch execution
// ---------------------------------------------------------------------------

// Only GUI actions belong in a batch. Reuse their handlers and schemas, including
// any driver-specific argument translations, without exposing arbitrary RPCs.
const batchActions = [
	cuaClick, cuaRightClick, cuaDoubleClick, cuaSetValue, cuaTypeText, cuaTypeTextChars,
	cuaPressKey, cuaHotkey, cuaScroll,
];

// TypeBox 0.34 returns an iterator with .First() and uses `path`; Pi 1.x loads
// TypeBox 1.x, which returns an array and uses `instancePath`. Iterate both.
export function firstError(schema: Parameters<typeof Value.Errors>[0], value: unknown): { where: string; message: string } | undefined {
	for (const issue of Value.Errors(schema, value) as Iterable<{ path?: string; instancePath?: string; message: string; params?: Record<string, unknown> }>) {
		const extra = issue.params?.additionalProperties ?? issue.params?.additionalProperty;
		const names = Array.isArray(extra) ? extra.join(", ") : typeof extra === "string" ? extra : "";
		const where = issue.instancePath ?? issue.path ?? "";
		return { where: where || "/", message: names ? `${issue.message} (${names})` : issue.message };
	}
}

export function validateAction(name: string, args: Record<string, unknown>) {
	const action = batchActions.find((tool) => tool.name === name);
	if (!action) throw new Error(`Unsupported GUI action: ${name}`);
	const issue = firstError({ ...action.parameters, additionalProperties: false }, args);
	if (issue) throw new Error(`Invalid ${name} arguments at ${issue.where}: ${issue.message}`);
	return action;
}

const cuaBatch = defineTool({
	name: "cua_batch",
	label: "CUA Batch",
	description: "Run ordered GUI actions on a stable AX snapshot. Each args object uses the named tool's parameters. Stops at the first failure and returns the step and current AX tree.",
	promptSnippet: "Execute known GUI actions in sequence without model round trips",
	promptGuidelines: [
		"Use cua_batch for known steps on a stable window. End the batch before an action needs new indices or a decision.",
		"Every step is validated before the first runs. A step the driver cannot verify stops the batch: read the window before going on.",
		"Prefer cua_run_steps when steps need wait_for/expect checks or you want the result read in the same call.",
	],
	executionMode: "sequential",
	parameters: Type.Object({
		pid: OptionalPid,
		window_id: OptionalWindowId,
		actions: Type.Array(Type.Object({
			tool: Type.Union(batchActions.map((action) => Type.Literal(action.name))),
			args: Type.Record(Type.String(), Type.Unknown(), { description: "Tool arguments; pid and window_id may be supplied at batch level" }),
		}), { minItems: 1 }),
		delay_ms: Type.Optional(Type.Integer({ description: "Delay between actions in milliseconds", minimum: 0, maximum: 2147483647, default: 0 })),
	}),
	async execute(id, params, signal, _onUpdate, ctx) {
		return runBatch(params, (name, args) => invokeAction(id, name, args, signal, ctx), signal, validateAction);
	},
});

async function invokeAction(id: string, name: string, args: Record<string, unknown>,
	signal: AbortSignal | undefined, ctx: ExtensionContext,
) {
	const action = validateAction(name, args);
	// Keep the exact validated child call visible to Pi's nested policy. The
	// child handler, not this parent, may consume a scoped goal observation.
	if (ctx && "executeTool" in ctx && typeof ctx.executeTool === "function") {
		const { result, isError } = await ctx.executeTool(name, args, { signal });
		return { ...result, details: result.details ?? {}, isError: isError || ("isError" in result && result.isError === true) };
	}
	return action.execute(id, args, signal, undefined, ctx);
}

const Check = Type.Record(Type.String(), Type.Unknown(), { description: "{role?, name?, text?, gone?, value?, value_contains?, enabled?, selected?, timeout_ms?}" });

const cuaRunSteps = defineTool({
	name: "cua_run_steps",
	label: "CUA Run Steps",
	executionMode: "sequential",
	description: "Run ordered GUI actions in one driver request, with optional wait_for/expect checks per step and one observation read of what changed. Stops at the first failing step and never retries.",
	promptSnippet: "Act and observe in one driver call, with per-step checks",
	promptGuidelines: [
		"Use cua_run_steps for known actions that need proof: add expect checks (for example {role:'button', name:'Send', enabled:true}) and keep observe:{} to get what changed.",
		"Element indices must come from the latest read of the same window. A stale index refuses the whole call before any input.",
		"If the reply reports unverified steps or no observation, read the window before any further input. Never resend the same steps blindly.",
		"delivery_mode:'foreground' or foreground_fallback:true bring the window forward: use them only when the user allowed it.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		steps: Type.Array(Type.Object({
			tool: Type.Union(["click", "double_click", "right_click", "set_value", "type_text", "press_key", "hotkey", "scroll"].map((name) => Type.Literal(name))),
			args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "That tool's arguments; element_index from the latest read, or role/name to target by name" })),
			wait_for: Type.Optional(Check),
			expect: Type.Optional(Type.Array(Check, { minItems: 1, maxItems: 4 })),
			timeout_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })),
		}, { additionalProperties: false }), { minItems: 1, maxItems: 64 }),
		observe: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()], {
			description: "Observation read after the last step; default {} (changes since your last read, no screenshot). null skips it.",
		})),
		delivery_mode: OptionalDelivery,
		foreground_fallback: Type.Optional(Type.Boolean({ description: "Retry a background-refused step once in the foreground. Only with the user's permission." })),
		delay_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 2000 })),
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return runSteps(params, signal);
	},
});

const cuaVerifyState = defineTool({
	name: "cua_verify_state",
	label: "CUA Verify State",
	description: "Check up to 8 predicates against one window in the driver: element exists/enabled/selected/value_equals by role and label_contains. Each is satisfied, unsatisfied or unknown; unknown is never success.",
	promptSnippet: "Prove a postcondition (recipient chosen, button enabled, value set) without guessing",
	promptGuidelines: [
		"Use cua_verify_state at checkpoints before an irreversible step (sending, submitting) and after it.",
		"Treat unknown as not verified. Read the window or add another independent check.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		expect: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1, maxItems: 8, description: "Predicates, for example {element:{selector:{role:'AXButton', label_contains:'Send'}, enabled:true}}" }),
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return verifyState(params, signal);
	},
});

const SelectorParam = Type.Object({
	role: Type.String({ minLength: 1, maxLength: 40 }),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	label: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	identifier: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
}, { additionalProperties: false });

const cuaExecuteGoal = defineTool({
	name: "cua_execute_goal",
	label: "CUA Execute Goal",
	executionMode: "sequential",
	description: "Run a bounded navigation or form-preparation goal in one window. Free OpenCode Zen decisions select only approved controls until an exact completion condition is met.",
	promptSnippet: "Choose among approved live controls for a multi-step GUI goal in one window",
	promptGuidelines: [
		"Use for authorized navigation or form preparation with genuine branching. Use cua_batch for known actions.",
		"Only approve controls and text the user authorized. Keep credentials, private goals, submissions and irreversible actions out of the loop.",
		"A step with exactly one visible approved control runs without a model call. Set ordered:true for a linear flow; Zen decides only real branches.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		goal: Type.String({ minLength: 1, maxLength: 400, description: "Brief non-sensitive intent sent to OpenCode Zen" }),
		allow: Type.Array(Type.Union([
			Type.Object({ action: Type.Literal("press"), target: SelectorParam }, { additionalProperties: false }),
			Type.Object({ action: Type.Literal("set_value"), target: SelectorParam, value: Type.String({ maxLength: 2000 }) }, { additionalProperties: false }),
		]), { minItems: 1, maxItems: maxCandidates, description: "Exact user-authorized controls and fixed optional field values. Each approved action can run once." }),
		done: Type.Object({
			target: SelectorParam,
			value: Type.Optional(Type.String({ maxLength: 2000, description: "Exact AX value to check locally, when provided" })),
		}, { additionalProperties: false }),
		max_steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, default: 5 })),
		ordered: Type.Optional(Type.Boolean({ description: "Run allow in list order: the next unused visible action goes without a model decision. Default false." })),
	}),
	async execute(id, params, signal, _onUpdate, ctx) {
		return executeGoal(params, (name, args, actionSignal) => invokeAction(id, name, args, actionSignal, ctx), signal);
	},
});

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

function isDuplicateToolConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return /Tool ".*" conflicts with /.test(error.message);
}

const allTools = [
	cuaBatch,
	cuaRunSteps,
	cuaVerifyState,
	cuaExecuteGoal,
	cuaLaunchApp,
	cuaListApps,
	cuaListWindows,
	cuaGetWindowState,
	cuaGetAccessibilityTree,
	cuaScreenshot,
	cuaClick,
	cuaRightClick,
	cuaDoubleClick,
	cuaTypeText,
	cuaTypeTextChars,
	cuaSetValue,
	cuaPressKey,
	cuaHotkey,
	cuaScroll,
	cuaMoveCursor,
	cuaGetCursorPosition,
	cuaGetScreenSize,
	cuaGetConfig,
	cuaSetConfig,
	cuaCheckPermissions,
	cuaSetRecording,
	cuaGetRecordingState,
	cuaReplayTrajectory,
	cuaSetAgentCursorEnabled,
	cuaSetAgentCursorMotion,
	cuaGetAgentCursorState,
	cuaZoom,
];

export default function cuaDriverExtension(pi: ExtensionAPI): void {
	// Register all tools
	for (const tool of allTools) {
		try {
			pi.registerTool(tool);
		} catch (error) {
			if (isDuplicateToolConflict(error)) return;
			throw error;
		}
	}

	pi.registerCommand("cua-run", {
		description: 'Run a trusted GUI skill: /cua-run [--smart] <name> [{"key":"value"}]',
		handler: async (args, ctx) => {
			try {
				const result = await runSkill(args, validateAction, ctx.signal);
				ctx.ui.notify(`Completed ${result.details.completed} actions.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	// Register a /cua-status command for quick diagnostics
	pi.registerCommand("cua-status", {
		description: "Check cua-driver setup status (CLI, daemon, permissions)",
		handler: async (_args, ctx) => {
			const setup = await validateSetup(ctx);

			const lines = [
				"**CUA Driver Status**",
				`CLI: ${setup.cliAvailable ? "✅ installed" : "❌ not found"}`,
				`Daemon: ${setup.daemonRunning ? "✅ running" : "❌ not running"}`,
				formatPermissions(setup.permissions),
				`Overall: ${setup.ready ? "✅ ready" : "❌ not ready"}`,
			];

			if (!setup.cliAvailable) {
				lines.push(
					"",
					"Install cua-driver:",
					'/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"',
				);
			}

			if (setup.cliAvailable && !setup.daemonRunning) {
				lines.push("", "Start daemon: open -n -g -a CuaDriver --args serve");
			}

			if (!setup.permissions.accessibility || !setup.permissions.screenRecording) {
				lines.push(
					"",
					"Grant permissions in System Settings → Privacy & Security → Accessibility & Screen Recording",
				);
			}

			const shadows = await shadowingSkills(process.cwd(), ownSkillPath());
			if (shadows.length) lines.push("", "Skill name conflicts:", ...shadows);

			ctx.ui.notify(lines.join("\n"), setup.ready && !shadows.length ? "info" : "warning");
		},
	});

	pi.on("context", compactContext);

	pi.on("tool_call", async (event) => {
		if (event.toolName !== "bash") return;
		const command = (event.input as { command?: unknown }).command;
		const reason = typeof command === "string" ? cliBypass(command) : undefined;
		if (reason) return { block: true, reason };
	});

	// Session lifecycle
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		try {
			for (const warning of await shadowingSkills(ctx.cwd ?? process.cwd(), ownSkillPath())) ctx.ui.notify(warning, "warning");
		} catch {
		}

		// Quick check — don't block startup if cua-driver isn't installed
		try {
			const setup = await validateSetup(ctx);
			if (!setup.cliAvailable) {
				ctx.ui.notify(
					"cua-driver CLI not found. Install: /bin/bash -c \"$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)\"",
					"warning",
				);
				return;
			}
			if (!setup.daemonRunning) {
				ctx.ui.notify("cua-driver daemon is not running. Use /cua-status to diagnose.", "warning");
			}
			if (!setup.permissions.accessibility || !setup.permissions.screenRecording) {
				ctx.ui.notify(
					`cua-driver permissions incomplete. Accessibility: ${setup.permissions.accessibility ? "✅" : "❌"}, Screen Recording: ${setup.permissions.screenRecording ? "✅" : "❌"}`,
					"warning",
				);
			}
		} catch {
			// Silently skip — don't block startup
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		try {
			await discardRecording();
		} catch (error) {
			ctx.ui.notify(`Check the CUA recorder: ${error}`, "warning");
		}
		// Release our connection without stopping the shared daemon.
		clearSnapshots();
		closeDaemonConnection();
	});
}
