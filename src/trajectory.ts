import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { AXNode, Selector } from "./ax.js";
import { checkResult } from "./batch.js";
import { callTool, type CuaResult } from "./client.js";
import { isUnverified, knownOffSpace, markUnverified, reconcileBlock, recordRead, resolveToken, scanWindow, recordedSelector, snapshotToken, windowsFor } from "./windows.js";
import { fallbackBlock, noteFallback, noteInput, sendBlock } from "./guards.js";
import { goalObservation, type GoalObservation } from "./goal-observation.js";
import { maxCandidates, pickDecision } from "./decision.js";
import { attachTimings, timed, withTimings } from "./metrics.js";
import { callQuiet, runStepsQuiet } from "./pacing.js";
import { actionable, blockedTarget, labelOf, matchesSelector, selectorOf, shortlist, supportedFor } from "./decision-targets.js";

const text = Type.String({ minLength: 1 });
const stepSchema = Type.Object({
	tool: text,
	bundle_id: text,
	window_title: Type.Optional(text),
	selector: Type.Optional(Type.Object({
		role: text, title: Type.Optional(text), label: Type.Optional(text), identifier: Type.Optional(text),
	}, { additionalProperties: false })),
	args: Type.Record(Type.String(), Type.Unknown()),
}, { additionalProperties: false });
const skillSchema = Type.Object({ version: Type.Literal(1), steps: Type.Array(stepSchema, { minItems: 1 }) });
type Step = Static<typeof stepSchema>;
type Args = Record<string, unknown>;
type ValidateAction = (tool: string, args: Args) => void;
interface Recording {
	dir: string;
	steps: Step[];
	running?: Awaited<ReturnType<typeof apps>>;
	error?: string;
}
let recording: Recording | undefined;

export function isRecording(): boolean {
	return recording !== undefined;
}

function root(): string {
	return join(homedir(), ".pi", "cua-trajectories");
}

function directory(path: string): string {
	return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(path);
}

async function apps(signal?: AbortSignal) {
	// The native desktop snapshot reports running apps without scanning every installed bundle.
	const result = await callTool("get_accessibility_tree", {}, { signal, raw: true });
	checkResult(result);
	return (result.details.apps as Array<{ pid: number; bundle_id: string }>).filter((app) => app.pid > 0);
}

async function windows(pid: number, signal?: AbortSignal) {
	const result = await callTool("list_windows", { pid }, { signal });
	checkResult(result);
	return windowsFor(result.details, pid);
}

function unique<T>(values: T[], target: string): T {
	if (values.length !== 1) throw new Error(`Expected one ${target}, found ${values.length}.`);
	return values[0];
}

export function resolveSelector(nodes: AXNode[], selector: Selector): number {
	const { role, identifier, title, label } = selector;
	if (!identifier && !title && !label) throw new Error(`Missing AX identifier, title or label for ${role}.`);
	const matches = nodes.filter((n) => n.index !== undefined && matchesSelector(n, selector));
	return unique(matches, `${role} ${identifier ?? title ?? label}`).index!;
}

// Native turn folders describe the UI *after* dispatch. Capture the selector from
// the snapshot that supplied the action index instead, including inside batches.
async function captureStep(active: Recording, name: string, input: Args, signal?: AbortSignal): Promise<Step> {
	const { pid, window_id, element_index, snapshot_id: _snapshot, ...args } = input;
	if (typeof pid !== "number" || args.x !== undefined || args.y !== undefined) {
		throw new Error("Pixel actions have no semantic target.");
	}
	if (!active.running?.some((a) => a.pid === pid)) active.running = await apps(signal);
	const app = unique(active.running.filter((a) => a.pid === pid), "running app");
	const candidates = await windows(pid, signal);
	const window = unique(candidates.filter((w) => window_id === undefined || w.window_id === window_id), "target window");
	// delay_ms is a driver default for AX typing, not part of cua_type_text's Pi schema.
	// Keep an explicit delay (including 0) so replay reproduces the recorded keystrokes.
	const chars = name === "type_text" && typeof args.delay_ms === "number";
	if (name === "type_text" && !chars) delete args.delay_ms;
	const step: Step = { tool: chars ? "cua_type_text_chars" : `cua_${name}`, bundle_id: app.bundle_id, window_title: window.title || undefined, args };
	if (typeof element_index === "number") {
		step.selector = recordedSelector(pid, window.window_id, element_index);
		if (!step.selector) throw new Error(`No named AX target for ${name}. Read the window before recording this action.`);
	}
	return step;
}

function actionError(error: string, dispatched = false): CuaResult {
	return { content: [{ type: "text", text: error }], details: { error, dispatched }, isError: true };
}

// Inputs that change app state. A later one waits until an unverified earlier one is reconciled.
export const mutatingTools = new Set(["click", "right_click", "double_click", "set_value", "type_text", "press_key", "hotkey", "drag"]);

/**
 * Translate a Pi action to driver arguments: an element_index becomes a token of
 * the live snapshot, or the call is refused. snapshot_id never reaches the driver.
 */
export function wireArgs(args: Args): { wire: Args; token?: string } {
	const { pid, window_id, element_index, snapshot_id, ...rest } = args;
	const token = typeof pid === "number" && typeof window_id === "number" && typeof element_index === "number"
		? resolveToken(pid, window_id, element_index, typeof snapshot_id === "string" ? snapshot_id : undefined) : undefined;
	const wire: Args = token ? { ...rest, pid, window_id, element_token: token } : { ...rest, pid };
	if (!token) {
		if (window_id !== undefined) wire.window_id = window_id;
		if (element_index !== undefined) wire.element_index = element_index;
	}
	return { wire, token };
}

function actionMatches(goal: GoalObservation, name: string, args: Args): boolean {
	return goal.tool === name && goal.pid === args.pid && goal.window_id === args.window_id &&
		goal.element_index === args.element_index && goal.value === args.value &&
		Object.keys(args).every((key) => key === "pid" || key === "window_id" || key === "element_index" || key === "value");
}

async function fusedAction(goal: GoalObservation, token: string, options: { signal?: AbortSignal; timeout?: number }): Promise<CuaResult> {
	const { pid, window_id, tool, value } = goal;
	goal.dispatched = true;
	const result = await callTool("run_steps", {
		pid, window_id,
		steps: [{ tool, args: { pid, window_id, element_token: token, post_action_wait: "none", ...(value !== undefined && { value }) } }],
		observe: { include_screenshot: false, since: null },
	}, options);
	if (result.isError) return result;
	const { steps, observation } = result.details as {
		steps?: { ok?: boolean; message?: string }[];
		observation?: { ok?: boolean; state?: Record<string, unknown> };
	};
	if (result.details.ok === false || !Array.isArray(steps) || steps.length !== 1 || steps[0]?.ok !== true) {
		return actionError(steps?.[0]?.message || "Driver did not confirm the fused action.");
	}
	const state = observation?.state;
	if (observation?.ok && state?.pid === pid && state.window_id === window_id) {
		goal.nodes = recordRead(pid, window_id, { details: state, content: [] }, {}).nodes;
	}
	const details = { completed: 1 };
	return { content: [{ type: "text", text: "Driver completed one action." }], details, structuredContent: details };
}

async function dispatch(name: string, wire: Args, options: { signal?: AbortSignal; timeout?: number }, args: Args = wire): Promise<CuaResult> {
	const mutating = mutatingTools.has(name) && typeof wire.pid === "number";
	const target = { windowId: typeof wire.window_id === "number" ? wire.window_id : undefined, index: typeof args.element_index === "number" ? args.element_index : undefined };
	let result: CuaResult;
	try {
		result = name === "set_value" ? await callQuiet(wire, (sent) => callTool(name, sent, options)) : await callTool(name, wire, options);
	} catch (error) {
		options.signal?.throwIfAborted();
		if (mutating) markUnverified(wire.pid as number, name, knownOffSpace(wire.pid as number), { ...target, reason: "lost" });
		throw error;
	}
	if (mutating && !result.isError) {
		noteInput(name, args);
		noteFallback(name, args, result.details);
		if (isUnverified(result.details)) {
			markUnverified(wire.pid as number, name, result.details.on_current_space === false || knownOffSpace(wire.pid as number), { ...target, details: result.details });
		}
	}
	return result;
}

export function inputBlock(name: string, args: Args): string | undefined {
	if (!mutatingTools.has(name)) return;
	return reconcileBlock(args.pid) ?? sendBlock(name, args) ?? fallbackBlock(name, args);
}

export async function performAction(name: string, args: Args, options: { signal?: AbortSignal; timeout?: number }): Promise<CuaResult> {
	const active = recording;
	let token: string | undefined;
	let wire: Args;
	try {
		({ wire, token } = wireArgs(args));
	} catch (error) {
		return actionError(error instanceof Error ? error.message : String(error));
	}
	const blocked = inputBlock(name, args);
	if (blocked) return actionError(blocked);
	if (!active) {
		const goal = goalObservation.getStore();
		if (goal && actionMatches(goal, name, args)) {
			if (goal.dispatched) return actionError("The goal action was already dispatched.");
			if (token !== goal.token) return actionError("AX snapshot changed before the approved goal action.");
			if (token) return fusedAction(goal, token, options);
		}
		return dispatch(name, wire, options, args);
	}
	// An unsupported action must not turn a partial workflow into a reusable skill.
	if (!active.error) {
		try {
			active.steps.push(await captureStep(active, name, args, options.signal));
		} catch (err) {
			active.error = String(err);
		}
	}
	try {
		const result = await dispatch(name, wire, options, args);
		checkResult(result);
		return result;
	} catch (error) {
		active.error = `Action ${name} failed.`;
		throw error;
	}
}

export async function discardRecording(): Promise<void> {
	if (!recording) return;
	recording.error = "Recording interrupted by session shutdown.";
	try {
		await setRecording(false);
	} finally {
		recording = undefined;
	}
}

export async function setRecording(enabled: boolean, outputDir?: string, signal?: AbortSignal): Promise<CuaResult> {
	if (enabled) {
		if (recording) throw new Error("A CUA recording is already active.");
		const state = await callTool("get_recording_state", {}, { signal });
		checkResult(state);
		if (state.details.enabled || state.details.recording) throw new Error("Another recording is active.");
		let dir: string;
		if (outputDir) {
			dir = directory(outputDir);
			await mkdir(dir, { recursive: true, mode: 0o700 });
			if ((await readdir(dir)).length) throw new Error("Use a new or empty trajectory directory.");
		} else {
			await mkdir(root(), { recursive: true, mode: 0o700 });
			dir = await mkdtemp(join(root(), "workflow-"));
		}
		const result = await callTool("start_recording", { output_dir: dir, record_video: false }, { signal });
		checkResult(result);
		recording = { dir, steps: [] };
		return result;
	}
	const active = recording;
	if (!active) throw new Error("This session did not start a recording.");
	const state = await callTool("get_recording_state", {}, { signal });
	checkResult(state);
	if (state.details.output_dir !== active.dir || !(state.details.enabled || state.details.recording)) {
		recording = undefined;
		throw new Error("The active recording changed. No recording was stopped.");
	}
	const result = await callTool("stop_recording", {}, { signal });
	checkResult(result);
	recording = undefined;
	const { dir, steps, error } = active;
	const skill = { version: 1, steps };
	if (error || !Value.Check(skillSchema, skill)) {
		result.content.push({ type: "text", text: `No semantic skill saved: ${error ?? "no usable actions"}` });
	} else {
		const file = join(dir, "skill.json");
		await writeFile(file, JSON.stringify(skill, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		result.content.push({ type: "text", text: `Saved semantic workflow: ${file}` });
		result.details.skill_path = file;
	}
	return result;
}

// Permit substitutions only in text payloads. Command arguments cannot change a
// selector, app, tool, shortcut, or window, and never pass through a shell.
function prepare(step: Step, params: Record<string, string>, unused: Set<string>, validate: ValidateAction): Step {
	const args = { ...step.args };
	for (const key of ["pid", "window_id", "element_index", "x", "y"]) {
		if (key in args) throw new Error(`Recorded ${key} is not a semantic target.`);
	}
	for (const key of ["text", "value"]) {
		if (typeof args[key] !== "string") continue;
		args[key] = args[key].replace(/\{\{([\w-]+)\}\}/g, (_, name: string) => {
			if (!Object.hasOwn(params, name) || typeof params[name] !== "string") throw new Error(`Missing argument: ${name}`);
			unused.delete(name);
			return params[name];
		});
	}
	if (!step.selector && (step.tool.endsWith("click") || step.tool === "cua_set_value")) throw new Error("Missing AX selector.");
	if (step.selector && !(step.selector.identifier || step.selector.title || step.selector.label)) throw new Error("Empty AX selector.");
	// Validate every step before dispatching any side effects. IDs here are placeholders only.
	validate(step.tool, { ...args, pid: 1, ...(step.selector && { window_id: 1, element_index: 0 }) });
	return { ...step, args };
}

// Older native recordings lack pre-action targets. Only allow explicitly reviewed,
// non-indexed legacy actions; never pass stale indices to the native replay tool.
export async function replayLegacy(path: string, delay: number, validate: ValidateAction, signal?: AbortSignal) {
	if (recording) throw new Error("Stop the active recording before replay.");
	const dir = directory(path);
	const turns = (await readdir(dir)).filter((name) => name.startsWith("turn-"));
	if (!turns.length) throw new Error("No recorded turns found.");
	for (const turn of turns) {
		const action = JSON.parse(await readFile(join(dir, turn, "action.json"), "utf8"));
		if (!action.arguments || "element_index" in action.arguments) throw new Error("Re-record indexed actions to create skill.json.");
		validate(`cua_${action.tool ?? action.name}`, action.arguments);
	}
	return callTool("replay_trajectory", { dir, delay_ms: delay, stop_on_error: true }, { signal, timeout: 120_000 });
}

async function smartTarget(pid: number, windowId: number, nodes: AXNode[], step: Step, signal?: AbortSignal): Promise<number> {
	const selector = step.selector!;
	if (!supportedFor(step.tool, selector.role) || blockedTarget(selector) ||
		(step.tool === "cua_click" && (step.args.modifier || (step.args.count !== undefined && step.args.count !== 1) ||
			(step.args.action !== undefined && step.args.action !== "press")))) {
		throw new Error("Smart replay cannot retarget this action.");
	}
	const candidates = shortlist(nodes, selector, maxCandidates);
	const choice = await timed("decision", () => pickDecision(`Recorded control: ${labelOf(selector)}`, "Which option is the same control as the recorded control, including a rename? Do not choose a merely related control.",
		candidates.map((node, i) => ({ id: `c${i}`, label: labelOf(node) })), signal));
	if (!choice) throw new Error("Smart replay found no confident replacement.");
	const chosen = selectorOf(candidates[Number(choice.slice(1))]);
	// The user may have changed the window while Zen was deciding. Do not use the old index.
	const live = await scanWindow(pid, windowId, signal);
	checkResult(live.result);
	const index = resolveSelector(live.nodes, chosen);
	if (!live.nodes.some((n) => n.index === index && actionable(n) && !blockedTarget(n))) throw new Error("Replacement is no longer actionable.");
	return index;
}

export async function replay(path: string, params: Record<string, string>, delay: number, validate: ValidateAction, signal?: AbortSignal, smart = false): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => replayInner(path, params, delay, validate, signal, smart));
	return attachTimings(value, timings);
}

async function replayInner(path: string, params: Record<string, string>, delay: number, validate: ValidateAction, signal?: AbortSignal, smart = false): Promise<CuaResult> {
	if (recording) throw new Error("Stop the active recording before replay.");
	const file = join(directory(path), "skill.json");
	const skill: unknown = JSON.parse(await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new Error("Missing skill.json. Re-record this workflow with named AX controls.");
		throw error;
	}));
	if (!Value.Check(skillSchema, skill)) throw new Error("Invalid skill.json. Expected version 1 and a nonempty steps array.");
	const unused = new Set(Object.keys(params));
	const steps = skill.steps.map((step) => prepare(step, params, unused, validate));
	if (unused.size) throw new Error(`Unknown skill argument: ${[...unused].join(", ")}`);
	let running = await apps(signal);
	// Deterministic replay is one executor for the whole recorded flow: app and
	// window discovery are reused across steps that cannot change them, so a
	// form-fill skill spends its RPCs on the AX reads and actions, not on
	// re-listing the same apps and windows before every field. A step that can
	// open/close windows (launch, hotkey, press_key, a click that navigates)
	// invalidates only what it can affect.
	const windowCache = new Map<number, Awaited<ReturnType<typeof windows>>>();
	let decisionAttempts = 0;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		signal?.throwIfAborted();
		if (i && delay) await sleep(delay, undefined, { signal });
		try {
			const { pid } = unique(running.filter((a) => a.bundle_id === step.bundle_id), step.bundle_id);
			const titled = (list: Awaited<ReturnType<typeof windows>>) => list.filter((w) => !step.window_title || w.title === step.window_title);
			let candidates = windowCache.get(pid);
			if (!candidates || !titled(candidates).length) {
				candidates = await windows(pid, signal);
				windowCache.set(pid, candidates);
			}
			const { window_id } = unique(titled(candidates), "matching window");
			// Deterministic fast path: a run of consecutive field writes on the
			// same recorded window resolves against ONE fresh snapshot and goes
			// to the driver as ONE run_steps call. No model, no per-field read.
			// Only plain set_value steps qualify (no typing/keyboard/navigation,
			// no smart retargeting, no inter-step delay), so the recorded order
			// and targets are preserved exactly.
			if (!smart && !delay && step.tool === "cua_set_value" && step.selector) {
				const run = [i];
				while (run.length < 16) {
					const next = steps[run[run.length - 1] + 1];
					if (!next || next.tool !== "cua_set_value" || !next.selector ||
						next.bundle_id !== step.bundle_id || (next.window_title ?? "") !== (step.window_title ?? "")) break;
					run.push(run[run.length - 1] + 1);
				}
				if (run.length > 1) {
					const { result: writeRead, nodes } = await scanWindow(pid, window_id, signal);
					checkResult(writeRead);
					const wireSteps: Args[] = run.map((index) => {
						const item = steps[index];
						const write: Args = { ...item.args, pid, window_id, element_index: resolveSelector(nodes, item.selector!) };
						const blocked = inputBlock("set_value", write);
						if (blocked) throw new Error(`step ${index + 1} (${item.tool}): ${blocked}`);
						return { tool: "set_value", args: wireArgs(write).wire };
					});
					const batchResult = await runStepsQuiet(wireSteps, (sent) => dispatch("run_steps", {
						pid, window_id, steps: sent, observe: { include_screenshot: false, since: null },
					}, { signal }));
					checkResult(batchResult);
					const details = batchResult.details as { steps?: Array<{ ok?: boolean; message?: string }>; observation?: { ok?: boolean; state?: Record<string, unknown> } };
					if (!Array.isArray(details.steps) || !details.steps.length || details.steps.some((entry) => entry?.ok !== true)) {
						throw new Error(details.steps?.find((entry) => entry?.ok !== true)?.message ?? "Batched field write was not confirmed.");
					}
					const state = details.observation?.state;
					if (details.observation?.ok && state?.pid === pid && state?.window_id === window_id) {
						recordRead(pid, window_id, { details: state, content: [] }, {});
					}
					i += run.length - 1;
					continue;
				}
			}
			const args: Args = { ...step.args, pid };
			if (step.selector) {
				const { result, nodes } = await scanWindow(pid, window_id, signal);
				checkResult(result);
				args.window_id = window_id;
				try {
					args.element_index = resolveSelector(nodes, step.selector);
				} catch (error) {
					if (!smart) throw error;
					if (++decisionAttempts > 5) throw new Error("Smart replay reached its decision limit.");
					args.element_index = await smartTarget(pid, window_id, nodes, step, signal);
				}
			} else if (step.tool === "cua_scroll") {
				args.window_id = window_id;
			} else if (candidates.length !== 1) {
				throw new Error("Cannot safely route a focused keyboard action across multiple windows.");
			}
			const name = step.tool === "cua_type_text_chars" ? "type_text" : step.tool.slice(4);
			const blocked = inputBlock(name, args);
			if (blocked) throw new Error(blocked);
			// Modern drivers reject a raw element_index: send the fresh snapshot's token.
			const { wire } = wireArgs(args);
			// Only send a delay the recording actually captured. Forcing 0 here made
			// synthesized keystrokes fire in one burst and get dropped by terminals.
			checkResult(await dispatch(name, wire, { signal }, args));
			if (step.tool === "cua_launch_app" || step.tool === "cua_hotkey" || step.tool === "cua_press_key") {
				windowCache.clear();
				running = await apps(signal).catch(() => running);
			} else if (step.tool.endsWith("click") || step.tool === "cua_scroll") {
				// A click can navigate or open a sheet whose title changes; re-list
				// this app's windows on its next step, keep the other apps cached.
				windowCache.delete(pid);
			}
		} catch (error) {
			signal?.throwIfAborted();
			throw new Error(`Replay stopped at step ${i + 1} (${step.tool}): ${error instanceof Error ? error.message : error}`);
		}
	}
	return { content: [{ type: "text", text: `Completed ${steps.length} actions.` }], details: { completed: steps.length } };
}

export async function runSkill(command: string, validate: ValidateAction, signal?: AbortSignal): Promise<CuaResult> {
	const match = /^(?:(--smart)\s+)?([\w-][\w.-]*)(?:\s+(.+))?$/s.exec(command.trim());
	if (!match) throw new Error('Usage: /cua-run [--smart] <skill-name> [{"key":"value"}]');
	const params: unknown = JSON.parse(match[3] ?? "{}");
	if (!Value.Check(Type.Record(Type.String(), Type.String()), params)) throw new Error("Use a JSON object of string arguments.");
	const dir = join(root(), match[2]);
	if (dirname(await realpath(join(dir, "skill.json"))) !== join(await realpath(root()), match[2])) {
		throw new Error("The skill must be inside the trajectory directory.");
	}
	return replay(dir, params, 0, validate, signal, Boolean(match[1]));
}
