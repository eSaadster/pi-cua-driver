import { defineTool, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
	callTool,
	validateSetup,
	stopDaemon,
	type PermissionStatus,
} from "../src/client.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textResult(text: string, details?: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		details: details ?? {},
	};
}

function errorResult(message: string) {
	return {
		content: [{ type: "text" as const, text: `Error: ${message}` }],
		isError: true as const,
		details: {},
	};
}

function formatPermissions(p: PermissionStatus) {
	return `Accessibility: ${p.accessibility ? "✅ granted" : "❌ not granted"}\nScreen Recording: ${p.screenRecording ? "✅ granted" : "❌ not granted"}`;
}

// Common parameter schemas
const PidParam = Type.Number({ description: "Target process ID" });
const WindowIdParam = Type.Number({ description: "Window ID from launch_app or list_windows" });
const OptionalPid = Type.Optional(PidParam);
const OptionalWindowId = Type.Optional(WindowIdParam);
const OptionalElementIndex = Type.Optional(Type.Number({ description: "Element index from last get_window_state snapshot" }));
const OptionalX = Type.Optional(Type.Number({ description: "X coordinate in window-local screenshot pixels" }));
const OptionalY = Type.Optional(Type.Number({ description: "Y coordinate in window-local screenshot pixels" }));

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const cuaLaunchApp = defineTool({
	name: "cua_launch_app",
	label: "CUA Launch App",
	description:
		"Launch an app by bundle_id or name. Idempotent — returns existing pid if already running. Hidden launch (no focus steal). Returns pid + windows array.",
	promptSnippet: "Launch a macOS app by bundle_id in the background without stealing focus",
	promptGuidelines: [
		"Use cua_launch_app to start apps — it never steals focus or activates the target.",
		"Prefer bundle_id over name (e.g. 'com.apple.finder' not 'Finder').",
		"The returned windows array lets you skip a separate cua_list_windows call.",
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
		return await callTool("launch_app", params, { signal, timeout: 15_000 });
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
		filter: Type.Optional(Type.String({ description: "Optional name/bundle_id filter" })),
	}),
	async execute(_id, params, signal) {
		return await callTool("list_apps", params, { signal });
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
	description:
		"Snapshot a window's AX tree and screenshot. Populates the element_index cache for this (pid, window_id). Default capture_mode 'som' returns both tree and screenshot.",
	promptSnippet: "Snapshot a window's AX tree + screenshot; populates element_index cache",
	promptGuidelines: [
		"Call cua_get_window_state BEFORE every action — element_index values are only valid after a fresh snapshot.",
		"Call cua_get_window_state AFTER every action to verify it landed — compare the tree diff.",
		"The snapshot invariant is mandatory: snapshot before AND after every action.",
		"Element indices don't survive across snapshots or carry across windows of the same app.",
		"In som mode (default), reason over BOTH the tree AND the screenshot — they're complementary.",
		"Use the tree to find WHAT's clickable (roles, labels, element_index). Use the screenshot to decide WHICH one (visual context disambiguates duplicates).",
		"If the tree looks sparse (Chromium/Electron), retry once — first snapshot triggers AX population.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
		image_out: Type.Optional(Type.String({ description: "Path to write screenshot image to disk" })),
	}),
	async execute(_id, params, signal) {
		const args: Record<string, unknown> = {
			pid: params.pid,
			window_id: params.window_id,
		};
		if (params.image_out) {
			(args as any).image_out = params.image_out;
		}
		return await callTool("get_window_state", args, { signal, timeout: 30_000 });
	},
});

const cuaGetAccessibilityTree = defineTool({
	name: "cua_get_accessibility_tree",
	label: "CUA Get Accessibility Tree",
	description: "Get the AX tree for a window without a screenshot. Use when you only need element structure, not visual context.",
	promptSnippet: "Get AX tree only (no screenshot) for element discovery",
	promptGuidelines: [
		"Use cua_get_accessibility_tree when you need element indices but don't need a screenshot.",
		"Prefer cua_get_window_state (som mode) for the full picture.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
	}),
	async execute(_id, params, signal) {
		return await callTool("get_accessibility_tree", params, { signal, timeout: 15_000 });
	},
});

const cuaScreenshot = defineTool({
	name: "cua_screenshot",
	label: "CUA Screenshot",
	description: "Raw window screenshot (PNG). Separate from get_window_state — use for quick visual checks without AX tree walking.",
	promptSnippet: "Take a raw screenshot of a window (PNG only, no AX tree)",
	promptGuidelines: [
		"Use cua_screenshot for quick visual checks when you don't need element_index values.",
		"For the canonical action loop, use cua_get_window_state instead — it gives you both the tree and the screenshot.",
	],
	parameters: Type.Object({
		pid: PidParam,
		window_id: WindowIdParam,
	}),
	async execute(_id, params, signal) {
		return await callTool("screenshot", params, { signal, timeout: 15_000 });
	},
});

const cuaClick = defineTool({
	name: "cua_click",
	label: "CUA Click",
	description: "Click by element_index (preferred, AX-dispatched) or pixel coordinates (fallback for canvas/WebView). Works on backgrounded windows.",
	promptSnippet: "Click by element_index or pixel coordinates in a window",
	promptGuidelines: [
		"Prefer element_index over pixel coordinates — AX-dispatched clicks work on hidden/occluded/off-Space windows.",
		"Use pixel coordinates only for canvas, video, WebGL, or custom-drawn surfaces not in the AX tree.",
		"You MUST have called cua_get_window_state with the same (pid, window_id) before clicking by element_index.",
		"Pixel coordinates are window-local screenshot pixels (top-left origin, y-down) from the last snapshot.",
		"After clicking, re-snapshot with cua_get_window_state to verify the action landed.",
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
	}),
	async execute(_id, params, signal) {
		return await callTool("click", params, { signal });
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
	}),
	async execute(_id, params, signal) {
		return await callTool("right_click", params, { signal });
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
	}),
	async execute(_id, params, signal) {
		return await callTool("double_click", params, { signal });
	},
});

const cuaTypeText = defineTool({
	name: "cua_type_text",
	label: "CUA Type Text",
	description: "Type text via AXSelectedText write. Focuses element first. Use for standard text inputs.",
	promptSnippet: "Type text into a focused or element_index-targeted input",
	promptGuidelines: [
		"Use cua_type_text for standard text input fields.",
		"For Chromium/Electron inputs where type_text silently drops, use cua_type_text_chars instead.",
		"For replacing an entire field value, use cua_set_value instead.",
	],
	parameters: Type.Object({
		pid: PidParam,
		text: Type.String({ description: "Text to type" }),
		window_id: Type.Optional(WindowIdParam),
		element_index: OptionalElementIndex,
	}),
	async execute(_id, params, signal) {
		return await callTool("type_text", params, { signal });
	},
});

const cuaTypeTextChars = defineTool({
	name: "cua_type_text_chars",
	label: "CUA Type Text Chars",
	description: "Type text via CGEvent keystrokes (Unicode-safe). Reaches Chromium/Electron inputs where AX type_text doesn't work.",
	promptSnippet: "Type text via keystrokes — works in Chromium/Electron where AX typing fails",
	promptGuidelines: [
		"Use cua_type_text_chars when cua_type_text silently drops (Chromium, Electron, some web inputs).",
		"Supports Unicode/emoji. Uses CGEvent.postToPid — goes to the named pid, never leaks.",
	],
	parameters: Type.Object({
		pid: PidParam,
		text: Type.String({ description: "Text to type (Unicode-safe)" }),
		delay_ms: Type.Optional(Type.Number({ description: "Inter-key delay in ms", default: 0 })),
	}),
	async execute(_id, params, signal) {
		return await callTool("type_text_chars", params, { signal, timeout: 60_000 });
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
	}),
	async execute(_id, params, signal) {
		return await callTool("set_value", params, { signal });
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
	}),
	async execute(_id, params, signal) {
		return await callTool("press_key", params, { signal });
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
	}),
	async execute(_id, params, signal) {
		return await callTool("hotkey", params, { signal });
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
		return await callTool("scroll", params, { signal });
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
		"If tree is empty, capture_mode may be 'vision' — switch to 'som' with cua_set_config.",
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
		"Use cua_set_config to switch capture_mode: 'som' (default, tree+PNG), 'ax' (tree only), 'vision' (PNG only).",
		"Switch to 'som' when you need element_index dispatch. Switch to 'vision' for pure pixel workflows.",
	],
	parameters: Type.Object({
		key: Type.String({ description: "Config key, e.g. 'capture_mode'" }),
		value: Type.Any({ description: "Config value" }),
	}),
	async execute(_id, params, signal) {
		return await callTool("set_config", params, { signal });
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
		return await callTool("check_permissions", params, { signal });
	},
});

const cuaSetRecording = defineTool({
	name: "cua_set_recording",
	label: "CUA Set Recording",
	description: "Start or stop trajectory recording. Only use when user explicitly asks to record.",
	promptSnippet: "Start/stop trajectory recording",
	promptGuidelines: [
		"Only use cua_set_recording when the user explicitly asks to record a session.",
		"Do not auto-enable recording.",
	],
	parameters: Type.Object({
		enabled: Type.Boolean({ description: "True to start recording, false to stop" }),
	}),
	async execute(_id, params, signal) {
		return await callTool("set_recording", params, { signal });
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
	description: "Replay a recorded trajectory. element_index values don't survive across sessions.",
	promptSnippet: "Replay a recorded trajectory",
	promptGuidelines: [
		"element_index values from recorded trajectories may not map to current app state — re-snapshot after replay.",
	],
	parameters: Type.Object({
		path: Type.String({ description: "Path to the trajectory directory" }),
		speed: Type.Optional(Type.Number({ description: "Replay speed multiplier", default: 1 })),
	}),
	async execute(_id, params, signal) {
		return await callTool("replay_trajectory", params, { signal, timeout: 120_000 });
	},
});

const cuaSetAgentCursorEnabled = defineTool({
	name: "cua_set_agent_cursor_enabled",
	label: "CUA Set Agent Cursor Enabled",
	description: "Toggle the visual agent cursor overlay (triangle pointer that glides to click targets).",
	promptSnippet: "Toggle agent cursor overlay on/off",
	promptGuidelines: [
		"The agent cursor overlay shows a triangle pointer that animates to each click target.",
		"Useful for demos and screen recordings. Default: enabled.",
	],
	parameters: Type.Object({
		enabled: Type.Boolean({ description: "Enable or disable the cursor overlay" }),
	}),
	async execute(_id, params, signal) {
		return await callTool("set_agent_cursor_enabled", params, { signal });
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
	}),
	async execute(_id, params, signal) {
		return await callTool("set_agent_cursor_motion", params, { signal });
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
		return await callTool("get_agent_cursor_state", {}, { signal });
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
// Extension factory
// ---------------------------------------------------------------------------

function isDuplicateToolConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return /Tool ".*" conflicts with /.test(error.message);
}

const allTools = [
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

			ctx.ui.notify(lines.join("\n"), setup.ready ? "info" : "warning");
		},
	});

	// Session lifecycle
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;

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

	pi.on("session_shutdown", async () => {
		// Don't stop the daemon on session shutdown — it may be used by other clients
		// User can stop manually with `cua-driver stop`
	});
}
