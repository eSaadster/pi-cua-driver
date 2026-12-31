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
import { composite, discardRecording, performAction, replay, replayLegacy, runSkill, setRecording } from "../src/trajectory.js";
import { cliBypass, shadowingSkills } from "../src/guards.js";
import { reporting } from "../src/progress.js";
import { agentScreen, closeAgentScreen, findText, invokeMenu } from "../src/native.js";
import { beginVisual, discardVisual } from "../src/escalate.js";
import { cropScreenshot } from "../src/region.js";
import { runScript } from "../src/script.js";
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
const PidParam = Type.Number({ description: "Process ID" });
const WindowIdParam = Type.Number({ description: "Window ID" });
const OptionalPid = Type.Optional(PidParam);
const OptionalQuery = Type.Optional(Type.String({ description: "Case-insensitive substring filter on AX rows" }));
const OptionalWindowId = Type.Optional(WindowIdParam);
const OptionalElementIndex = Type.Optional(Type.Number({ description: "Index from the latest read of this window" }));
const OptionalX = Type.Optional(Type.Number({ description: "Window-local screenshot pixel" }));
const OptionalY = Type.Optional(Type.Number({ description: "Window-local screenshot pixel" }));
const OptionalRegion = Type.Optional(Type.Object({
	x: Type.Integer({ minimum: 0 }), y: Type.Integer({ minimum: 0 }),
	width: Type.Integer({ minimum: 1 }), height: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false, description: "Limit output to this rectangle in window screenshot pixels, origin top left" }));
const OptionalSession = Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Public task label, same on every call" }));
const OptionalDelivery = Type.Optional(Type.Union([Type.Literal("background"), Type.Literal("foreground")], {
	description: "foreground briefly fronts the window; the tools escalate to it themselves when the user is idle, so set it only with the user's permission",
}));
const OptionalSnapshotId = Type.Optional(Type.String({ pattern: "^s[0-9a-f]{8}$", description: "Snapshot the element_index came from" }));
const ReadParams = {
	since: Type.Optional(Type.String({ minLength: 1, description: "\"latest\" or a snapshot_id: only what changed since" })),
	max_elements: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Default 250" })),
	max_depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
	view: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("actionable")], { description: "actionable: controls only, goal-ranked" })),
	goal: Type.Optional(Type.String({ maxLength: 400, description: "Orders the actionable view; stays local" })),
	include_static_text: Type.Optional(Type.Boolean({ description: "Static text in the actionable view" })),
	session: OptionalSession,
};

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const cuaLaunchApp = defineTool({
	name: "cua_launch_app",
	label: "CUA Launch App",
	description:
		"Launch an app in the background. Returns pid, windows, window_id and the AX tree.",
	promptSnippet: "Launch a macOS app in the background without stealing focus",
	promptGuidelines: [
		"Start apps with cua_launch_app (bundle_id preferred; urls opens browser windows), never 'open -a' or osascript: they steal focus. Use its pid, window_id and AX tree directly.",
	],
	parameters: Type.Object({
		bundle_id: Type.Optional(Type.String({ description: "e.g. com.apple.finder" })),
		name: Type.Optional(Type.String({ description: "Fallback if bundle_id is unknown" })),
		urls: Type.Optional(Type.Array(Type.String())),
		arguments: Type.Optional(Type.Array(Type.String())),
	}),
	async execute(_id, params, signal, onUpdate) {
		discardVisual();
		return reporting(onUpdate, (progress) => launchWithAX(params, signal, progress));
	},
});

const cuaListApps = defineTool({
	name: "cua_list_apps",
	label: "CUA List Apps",
	description: "List running and installed apps. Not needed after cua_launch_app, which returns the pid.",
	promptSnippet: "List running/installed macOS apps",
	parameters: Type.Object({
		filter: Type.Optional(Type.String({ description: "Case-insensitive substring of name or bundle_id" })),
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
	description: "List a pid's windows: window_id, title, bounds, on_current_space. cua_launch_app already returns them.",
	promptSnippet: "List windows for a macOS app by pid",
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
	description: "Read a window. mode 'ax' (default) gives element indices without a screenshot.",
	promptSnippet: "Read window state, AX only by default",
	promptGuidelines: [
		"Follow the pi-cua-driver skill, not the cua-driver skill: never call the cua-driver CLI from bash, it bypasses this extension's guards.",
		"Element indices come from the latest read of the same pid and window_id. Re-read after navigation or layout changes.",
		"A read never proves that an input worked: compare it with the change the input should make (window title, selected row, field value).",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		mode: Type.Optional(Type.Union([Type.Literal("ax"), Type.Literal("som"), Type.Literal("vision")], { default: "ax" })),
		query: OptionalQuery,
		image_out: Type.Optional(Type.String({ description: "Image path, only when asked" })),
		...ReadParams,
	}),
	async execute(_id, params, signal) {
		const { pid, window_id, mode = "ax", image_out, query, since, max_elements, max_depth, session, view, goal, include_static_text } = params;
		const finish = mode === "vision" || mode === "som" ? beginVisual(pid, window_id) : undefined;
		const result = mode !== "vision"
			? await readWindow(pid, window_id, signal, { mode, image_out, query, since, max_elements, max_depth, session, view, goal, includeStaticText: include_static_text })
			: await callTool("get_window_state", { pid, window_id, capture_mode: mode, screenshot_out_file: image_out }, { signal, raw: true });
		if (!result.isError && result.content.some(part => part.type === "image")) finish?.(result.details.capture_id);
		return result;
	},
});

const cuaGetAccessibilityTree = defineTool({
	name: "cua_get_accessibility_tree",
	label: "CUA Get Accessibility Tree",
	description: "Read a window's AX tree and element indices, no screenshot.",
	promptSnippet: "Start window inspection here: AX tree and element indices",
	promptGuidelines: ["Never start with a screenshot. Retry an empty Chromium or Electron AX tree once; use cua_screenshot and pixels only if it stays empty."],
	parameters: Type.Object({ pid: PidParam, window_id: WindowIdParam, query: OptionalQuery, ...ReadParams }),
	async execute(_id, params, signal) {
		const { pid, window_id, query, since, max_elements, max_depth, session, view, goal, include_static_text } = params;
		return readWindow(pid, window_id, signal, { query, since, max_elements, max_depth, session, view, goal, includeStaticText: include_static_text });
	},
});

const cuaScreenshot = defineTool({
	name: "cua_screenshot",
	label: "CUA Screenshot",
	description: "Window PNG, only when the AX tree is empty (canvas, custom WebView) or to check a terminal.",
	promptSnippet: "Fallback for an empty AX tree only",
	parameters: Type.Object({ pid: PidParam, window_id: WindowIdParam, region: OptionalRegion }),
	async execute(_id, { region, pid, window_id }, signal) {
		const finish = beginVisual(pid, window_id);
		const shot = await callTool("get_window_state", { pid, window_id, capture_mode: "vision" }, { signal, timeout: 15_000, raw: true });
		const result = region === undefined ? shot : await cropScreenshot(shot, region);
		if (!result.isError && result.content.some(part => part.type === "image")) finish(shot.details.capture_id);
		return result;
	},
});

const cuaClick = defineTool({
	name: "cua_click",
	label: "CUA Click",
	description: "Click by element_index, or by screenshot pixels only when the AX tree is empty. Works on background windows.",
	promptSnippet: "Click by element_index or pixel coordinates",
	promptGuidelines: [
		"When a background click, key or hotkey leaves the window unchanged (same title and controls), the same call sends it once more in the foreground, but only while the user has been idle for 3 s, never for a send, and once per input; the reply says what happened and shows the window. If it says the user was busy or the window still did not change, do not repeat it: tell the user. PI_CUA_FOREGROUND=ask or never turns the automatic re-send off.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: Type.Optional(Type.Number({ description: "Required with element_index" })),
		element_index: OptionalElementIndex,
		x: OptionalX,
		y: OptionalY,
		action: Type.Optional(Type.String({ description: "AX action, e.g. 'pick' for a menu item", default: "press" })),
		count: Type.Optional(Type.Number({ default: 1 })),
		modifier: Type.Optional(Type.Array(Type.String(), { description: "cmd, shift, option, ctrl" })),
		snapshot_id: OptionalSnapshotId,
		capture_id: Type.Optional(Type.String({ description: "With x and y from cua_find_text" })),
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
	description: "Right-click by element_index or pixels. On Chromium web content use element_index: a pixel right-click becomes a left click.",
	promptSnippet: "Right-click by element_index or pixel coordinates",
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
	description: "Double-click by element_index or pixels, e.g. to open a file. Uses AXOpen when advertised.",
	promptSnippet: "Double-click by element_index or pixel coordinates",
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
	description: "Insert text at the focus or element_index, through AX with a keystroke fallback. cua_set_value replaces a whole field.",
	promptSnippet: "Type text into a focused or element_index-targeted input",
	promptGuidelines: [
		"AX text writes do not reach terminals (Ghostty, Terminal, iTerm, cmux, Warp) or custom-drawn editors, even when the driver reports success. Check with cua_screenshot; prefer the app's CLI for terminals.",
	],
	parameters: Type.Object({
		pid: PidParam,
		text: Type.String(),
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
		delay_ms: Type.Optional(Type.Integer({ description: "Keystroke fallback delay; leave unset", minimum: 0, maximum: 200 })),
		x: Type.Optional(Type.Number({ description: "Only when the field is missing from the AX tree" })),
		y: Type.Optional(Type.Number({ description: "Only when the field is missing from the AX tree" })),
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
	description: "Same driver call as cua_type_text with a keystroke delay. Only when Unicode or keystrokes require it.",
	promptSnippet: "Unicode or keystroke fallback only; prefer cua_set_value or cua_type_text",
	parameters: Type.Object({
		pid: PidParam,
		text: Type.String(),
		delay_ms: Type.Optional(Type.Integer({ description: "Leave unset for the driver default", minimum: 0, maximum: 200 })),
	}),
	async execute(_id, params, signal) {
		return performAction("type_text", params, { signal, timeout: 60_000 });
	},
});

const cuaSetValue = defineTool({
	name: "cua_set_value",
	label: "CUA Set Value",
	description: "Replace the whole value of a text field, slider, stepper or checkbox through AX.",
	promptSnippet: "Set a control value directly via AX",
	promptGuidelines: [
		"On minimized windows prefer an AX write or button press: Return and Space can fail silently.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		element_index: Type.Number(),
		value: Type.String(),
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
	description: "Press one key in the pid, at element_index if set, else at its current focus. Use cua_hotkey for combos.",
	promptSnippet: "Press a key, optionally focusing an element first",
	parameters: Type.Object({
		pid: PidParam,
		key: Type.String({ description: "e.g. return, space, escape, tab" }),
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
		modifiers: Type.Optional(Type.Array(Type.String(), { description: "cmd, shift, option, ctrl" })),
		x: Type.Optional(Type.Number({ description: "Only when the target is missing from the AX tree" })),
		y: Type.Optional(Type.Number({ description: "Only when the target is missing from the AX tree" })),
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
	description: "Send a modifier combo such as ['cmd','c'] to one pid, never to the foreground app.",
	promptSnippet: "Send a keyboard shortcut to a specific app by pid",
	promptGuidelines: [
		"Never send ⌘L or tab switches (⌘1-9, ⌘], ⌘[): they steal focus or flip tabs. Set a browser's address field with cua_set_value.",
	],
	parameters: Type.Object({
		pid: PidParam,
		keys: Type.Array(Type.String()),
		window_id: OptionalWindowId,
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
	description: "Scroll a window by pages (default) or pixels.",
	promptSnippet: "Scroll up/down/left/right in a window",
	parameters: Type.Object({
		pid: PidParam,
		direction: Type.Union([Type.Literal("up"), Type.Literal("down"), Type.Literal("left"), Type.Literal("right")]),
		amount: Type.Optional(Type.Number({ default: 1 })),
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
	description: "Check the driver's Accessibility and Screen Recording permissions, both required. Use after a permission error.",
	promptSnippet: "Check macOS Accessibility and Screen Recording permissions",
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
	description: "Start or stop workflow recording. Saves inputs, AX data and screenshots.",
	promptSnippet: "Record a new app workflow with permission",
	promptGuidelines: [
		"Offer to save novel multi-step workflows. Only record with explicit consent, never capture secrets, and always stop your recording.",
	],
	parameters: Type.Object({
		enabled: Type.Boolean(),
		output_dir: Type.Optional(Type.String({ description: "New directory, default under ~/.pi/cua-trajectories/" })),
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
	description: "Run a trusted recorded skill.json against fresh AX selectors.",
	promptSnippet: "Replay a recorded trajectory",
	promptGuidelines: [
		"Before a multi-step GUI task check ~/.pi/cua-trajectories/ for a matching skill.json. Replay it only after checking its targets, inputs and authorization; check partial progress before retrying.",
	],
	parameters: Type.Object({
		path: Type.String({ description: "Trusted directory with skill.json" }),
		args: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Values for {{name}}" })),
		legacy: Type.Optional(Type.Boolean({ description: "Only reviewed non-indexed recordings with verified IDs" })),
		smart: Type.Optional(Type.Boolean({ description: "Send candidate labels to OpenCode Zen if local matching fails; needs the user's permission" })),
		delay_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000, default: 0 })),
		speed: Type.Optional(Type.Number({ description: "Legacy", exclusiveMinimum: 0 })),
	}),
	async execute(_id, params, signal, onUpdate) {
		const delay_ms = params.delay_ms ?? (params.speed ? Math.min(10000, Math.round(500 / params.speed)) : 0);
		if (params.legacy) {
			if (params.args || params.smart) throw new Error("Legacy recordings do not support arguments or smart replay.");
			return reporting(onUpdate, (progress) => {
				progress?.("driver replaying the recorded turns");
				return replayLegacy(params.path, delay_ms, validateAction, signal);
			});
		}
		return reporting(onUpdate, (progress) => replay(params.path, params.args ?? {}, delay_ms, validateAction, signal, params.smart, progress));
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
	description: "Run known GUI actions in order on one stable window; args take the named tool's parameters. Stops at the first failure with the AX tree.",
	promptSnippet: "Execute known GUI actions in sequence without model round trips",
	promptGuidelines: [
		"Prefer cua_run_steps with a final expect for predictable forms and navigation. Use cua_batch for stable targets needing individual tool checks; stop at a new screen or unverified input.",
	],
	executionMode: "sequential",
	parameters: Type.Object({
		pid: OptionalPid,
		window_id: OptionalWindowId,
		actions: Type.Array(Type.Object({
			tool: Type.Union(batchActions.map((action) => Type.Literal(action.name))),
			args: Type.Record(Type.String(), Type.Unknown()),
		}), { minItems: 1 }),
		delay_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647, default: 0 })),
	}),
	async execute(id, params, signal, onUpdate, ctx) {
		return reporting(onUpdate, (progress) => composite.run(true, () => runBatch(params, (name, args) => invokeAction(id, name, args, signal, ctx), signal, validateAction, progress)));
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

const Check = Type.Record(Type.String(), Type.Unknown(), { description: "Only these fields: {role?, name?, label?, text?, nth?, gone?, value?, value_contains?, enabled?, selected?, timeout_ms?}; value must be a non-empty string" });

const cuaRunSteps = defineTool({
	name: "cua_run_steps",
	label: "CUA Run Steps",
	executionMode: "sequential",
	description: "Run GUI actions in one driver request with optional wait_for/expect checks per step, then read what changed. Stops at the first failing step, never retries.",
	promptSnippet: "Act and observe in one driver call, with per-step checks",
	promptGuidelines: [
		"Plan past the current screen: one cua_run_steps call can carry steps for screens its earlier steps open, addressed by args {role, name} (e.g. {role:'link', name:'Profile'}) instead of element_index. A missing or ambiguous target stops the call there with a fresh tree: re-plan from it.",
		"Put an expect on the last step for the content you came for. The reply ends with the post-action tree (observe.query reaches page content): use it instead of another read.",
		"Index steps go before named steps. Sends and other sensitive controls are refused by name: use element_index after a read.",
		"An unverified input is read back inside the same call and the reply ends with that tree: act from it. Read the window yourself only when a reply says partial, not reconciled, Stop, or no observation. Never resend steps blindly.",
		"At most one send (Return in a composer, or a Send button) per call. After a send, read the composer before any other send.",
		"A step whose expect fails with the window unchanged is re-sent once in the foreground when the user is idle. Set delivery_mode:'foreground', foreground_fallback or pixel clicks yourself only with the user's permission, and once per target.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		steps: Type.Array(Type.Object({
			tool: Type.Union(["click", "double_click", "right_click", "set_value", "type_text", "press_key", "hotkey", "scroll"].map((name) => Type.Literal(name))),
			args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "That tool's arguments: element_index from the latest read, or role and name (optional nth) for a control on this or a later screen" })),
			wait_for: Type.Optional(Check),
			expect: Type.Optional(Type.Array(Check, { minItems: 1, maxItems: 4 })),
			timeout_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })),
		}, { additionalProperties: false }), { minItems: 1, maxItems: 64 }),
		observe: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()], {
			description: "Read after the last step; default {} (changes only, or the full tree when a step is named). null skips it.",
		})),
		delivery_mode: OptionalDelivery,
		foreground_fallback: Type.Optional(Type.Boolean({ description: "Retry a refused step once in the foreground; only with the user's permission" })),
		delay_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 2000 })),
		session: OptionalSession,
	}),
	async execute(_id, params, signal, onUpdate) {
		return reporting(onUpdate, (progress) => runSteps(params, signal, progress));
	},
});

const cuaVerifyState = defineTool({
	name: "cua_verify_state",
	label: "CUA Verify State",
	description: "Check up to 8 element predicates (exists, enabled, selected, value_equals) in one window. Each is satisfied, unsatisfied or unknown.",
	promptSnippet: "Prove a postcondition (recipient chosen, button enabled, value set)",
	promptGuidelines: [
		"Verify before and after an irreversible step (send, submit). unknown is not verified: read the window or add another check.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		expect: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1, maxItems: 8, description: "e.g. {element:{selector:{role:'AXButton', label_contains:'Send'}, enabled:true}}" }),
		session: OptionalSession,
	}),
	async execute(_id, params, signal) {
		return verifyState(params, signal);
	},
});

const cuaInvokeMenu = defineTool({
	name: "cua_invoke_menu",
	label: "CUA Invoke Menu",
	executionMode: "sequential",
	description: "Run one app menu command by its exact path, then read the window. Waits for the user to be idle: the app may come forward for a moment.",
	promptSnippet: "Run an app menu command by path, e.g. ['File','New Window']",
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		path: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 2, maxItems: 16 }),
		delivery_mode: OptionalDelivery,
	}),
	async execute(_id, params, signal, onUpdate) {
		return reporting(onUpdate, (progress) => invokeMenu(params, signal, progress));
	},
});

const cuaFindText = defineTool({
	name: "cua_find_text",
	label: "CUA Find Text",
	description: "Recognise on-screen text and its click point, without sending an image. Only for text missing from the AX tree.",
	promptSnippet: "Locate canvas text the AX tree does not have",
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		query: Type.Optional(Type.String({ description: "Case-insensitive; a|b for either" })),
		region: OptionalRegion,
	}),
	async execute(_id, params, signal) {
		return findText(params, signal);
	},
});

const cuaAgentScreen = defineTool({
	name: "cua_agent_screen",
	label: "CUA Agent Screen",
	executionMode: "sequential",
	description: "move: put a window on a virtual display off the user's screens. close: remove it and return the windows.",
	promptSnippet: "Work on a window off the user's screen",
	promptGuidelines: [
		"Use cua_agent_screen only when the user agrees to it. Close it when the task ends, also on failure.",
	],
	parameters: Type.Object({
		action: Type.Union([Type.Literal("move"), Type.Literal("close")]),
		pid: OptionalPid,
		window_id: OptionalWindowId,
	}),
	async execute(_id, params, signal) {
		return agentScreen(params, signal);
	},
});

const cuaRunScript = defineTool({
	name: "cua_run_script",
	label: "CUA Run Script",
	executionMode: "sequential",
	description: "Run JavaScript (an async function body) against one window in one call, for loops and branches. API: app.query({role?,name?,text?}), app.waitFor({role?,name?,text?,gone?,value?,timeout_ms?}), app.read({query?}), app.click(t), app.doubleClick(t), app.setValue(t,value), app.typeText(text,t), app.pressKey(key), app.scroll(t,direction,amount?), sleep(ms); t is {role,name,nth?}, nth from 0. All are async. Return a small JSON value.",
	promptSnippet: "Loop or branch over one window's controls in one call",
	promptGuidelines: [
		"Use cua_run_script when the steps need a loop or a branch; cua_run_steps for a fixed list. Sends, Return and sensitive controls are refused inside a script.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		script: Type.String({ minLength: 1, maxLength: 20_000 }),
		timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 120_000, description: "Default 30000" })),
	}),
	async execute(_id, params, signal, onUpdate) {
		return reporting(onUpdate, (progress) => runScript(params, signal, progress));
	},
});

const SelectorFields = {
	role: Type.String({ minLength: 1, maxLength: 40 }),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	label: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	identifier: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
};
const SelectorParam = Type.Object({
	...SelectorFields,
	parent: Type.Optional(Type.Object({
		...SelectorFields,
		contains: Type.Object({
			...SelectorFields,
			value: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		}, { additionalProperties: false }),
	}, { additionalProperties: false, description: "In ordered goals, scope the target to a unique AX container with an exact identifying descendant" })),
}, { additionalProperties: false });

const cuaExecuteGoal = defineTool({
	name: "cua_execute_goal",
	label: "CUA Execute Goal",
	executionMode: "sequential",
	description: "Run a bounded navigation or form goal in one window: picks only among approved controls (free OpenCode Zen for real branches) until the done condition holds.",
	promptSnippet: "Choose among approved live controls for a multi-step GUI goal in one window",
	promptGuidelines: [
		"Use cua_execute_goal for navigation with real branching; ordered:true for a linear flow. Approve only controls and text the user authorized; never credentials, submissions or irreversible actions.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		goal: Type.String({ minLength: 1, maxLength: 400, description: "Brief non-sensitive intent, sent to OpenCode Zen" }),
		allow: Type.Array(Type.Union([
			Type.Object({ action: Type.Literal("press"), target: SelectorParam }, { additionalProperties: false }),
			Type.Object({ action: Type.Literal("set_value"), target: SelectorParam, value: Type.String({ maxLength: 2000 }) }, { additionalProperties: false }),
		]), { minItems: 1, maxItems: maxCandidates, description: "User-authorized controls and fixed values; each runs at most once" }),
		done: Type.Object({
			target: SelectorParam,
			value: Type.Optional(Type.String({ maxLength: 2000, description: "Exact AX value, checked locally" })),
		}, { additionalProperties: false }),
		max_steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, default: 5 })),
		ordered: Type.Optional(Type.Boolean({ description: "Run allow in list order without model decisions" })),
		success_observation: Type.Optional(Type.Union([Type.Literal("tree"), Type.Literal("receipt")], {
			description: "Use 'receipt' if you only need proof of completion, not the next AX tree. Stops still include a tree.",
		})),
	}),
	async execute(id, params, signal, onUpdate, ctx) {
		return reporting(onUpdate, (progress) => composite.run(true, () => executeGoal(params, (name, args, actionSignal) => invokeAction(id, name, args, actionSignal, ctx), signal, progress)));
	},
});

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

function isDuplicateToolConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return /Tool ".*" conflicts with /.test(error.message);
}

const coreTools = [
	cuaBatch,
	cuaRunSteps,
	cuaVerifyState,
	cuaExecuteGoal,
	cuaRunScript,
	cuaInvokeMenu,
	cuaFindText,
	cuaAgentScreen,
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
	cuaCheckPermissions,
	cuaSetRecording,
	cuaReplayTrajectory,
];

const utilityTools = [
	cuaMoveCursor,
	cuaGetCursorPosition,
	cuaGetScreenSize,
	cuaGetConfig,
	cuaSetConfig,
	cuaGetRecordingState,
	cuaSetAgentCursorEnabled,
	cuaSetAgentCursorMotion,
	cuaGetAgentCursorState,
	cuaZoom,
];

export default function cuaDriverExtension(pi: ExtensionAPI): void {
	const tools = process.env.PI_CUA_ALL_TOOLS === "1" ? [...coreTools, ...utilityTools] : coreTools;
	for (const tool of tools) {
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
		try {
			const closed = await closeAgentScreen();
			if (closed.isError) {
				const message = closed.content.find((part) => part.type === "text");
				ctx.ui.notify(`Check the agent screen: ${message?.text ?? "cleanup could not be confirmed"}`, "warning");
			}
		} catch (error) {
			ctx.ui.notify(`Check the agent screen: ${error}`, "warning");
		}
		// Release our connection without stopping the shared daemon.
		clearSnapshots();
		closeDaemonConnection();
	});
}
