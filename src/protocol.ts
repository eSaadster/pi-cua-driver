import { randomBytes } from "node:crypto";

// Upstream 0.86 consolidated several desktop tools and moved the window
// snapshot flags. The Pi tools keep their names and schemas; this module maps
// each logical request to the native contract the running driver understands.
export const MODERN_DRIVER = "0.86.0";
export const DEFAULT_SESSION = `pi-cua-${process.pid}-${randomBytes(3).toString("hex")}`;

type Args = Record<string, unknown>;

/** SemVer comparison for the driver versions whose contracts differ here. */
export function isModernVersion(version: unknown): boolean {
	if (typeof version !== "string") return false;
	const parse = (value: string) => value.replace(/^v/, "").split(/[+-]/, 1)[0].split(".").map((part) => Number(part));
	const got = parse(version);
	const want = parse(MODERN_DRIVER);
	if (got.some((part) => !Number.isFinite(part)) || want.some((part) => !Number.isFinite(part))) return false;
	for (let i = 0; i < Math.max(got.length, want.length); i++) {
		const diff = (got[i] ?? 0) - (want[i] ?? 0);
		if (diff) return diff > 0;
	}
	return true;
}

function object(value: unknown): value is Args {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Translate one logical request to the 0.86+ native contract. */
export function modernizeCall(name: string, input: Args = {}): { name: string; args: Args } {
	const args: Args = { ...input };
	switch (name) {
		case "right_click":
			return { name: "click", args: { ...args, button: "right" } };
		case "double_click":
			return { name: "click", args: { ...args, count: args.count ?? 2 } };
		case "hotkey": {
			const keys = Array.isArray(args.keys) ? args.keys.filter((key): key is string => typeof key === "string") : [];
			const { keys: _keys, ...rest } = args;
			// The old tool took one chord. Its final key is press_key's key and
			// everything before it is a modifier.
			const key = keys.at(-1) ?? "";
			const modifiers = keys.slice(0, -1).map((modifier) => modifier === "command" ? "cmd" : modifier === "control" ? "ctrl" : modifier);
			return { name: "press_key", args: { ...rest, key, ...(modifiers.length && { modifiers }) } };
		}
		case "scroll":
			return { name, args: { ...args, ...(args.by === undefined && { by: "page" }), ...(args.amount === undefined && { amount: 1 }) } };
		case "get_window_state": {
			const mode = args.capture_mode;
			delete args.capture_mode;
			if (mode === "vision") {
				args.include_accessibility_tree = false;
				if (args.include_screenshot === undefined) args.include_screenshot = true;
			} else if (mode === "som") {
				if (args.include_screenshot === undefined) args.include_screenshot = true;
			} else if (mode === "ax") {
				if (args.include_screenshot === undefined) args.include_screenshot = false;
			}
			// Requests already written in the new shape (the screenshot read
			// behind cua_find_text, for example) are left as supplied.
			return { name, args };
		}
		case "run_steps": {
			if (!Array.isArray(args.steps)) return { name, args };
			// This driver refreshes its own snapshot while executing steps, so its
			// "latest" baseline is not the row set the extension last showed the
			// model. Ask for the full observation (or keep an explicit since).
			const observe = object(args.observe) && args.observe.since === undefined ? { ...args.observe, since: null } : args.observe;
			return {
				name,
				args: {
					...args,
					...(observe !== undefined && { observe }),
					steps: args.steps.map((step) => {
						if (!object(step) || typeof step.tool !== "string") return step;
						const mapped = modernizeCall(step.tool, object(step.args) ? step.args : {});
						return { ...step, tool: mapped.name, args: mapped.args };
					}),
				},
			};
		}
		case "set_agent_cursor_enabled":
			delete args.cursor_id;
			return { name: "set_agent_cursor", args };
		case "set_agent_cursor_motion": {
			const { cursor_id: _cursor, session: _session, motion, ...settings } = args;
			return { name: "set_agent_cursor", args: { motion: object(motion) ? motion : settings } };
		}
		case "get_agent_cursor_state": {
			const { cursor_id: _cursor, ...rest } = args;
			return { name, args: rest };
		}
		default:
			return { name, args };
	}
}
