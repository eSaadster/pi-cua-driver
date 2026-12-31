import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { AXNode, Selector } from "./ax.js";
import { checkResult } from "./batch.js";
import { callTool, type CuaResult } from "./client.js";
import { isUnverified, knownOffSpace, markUnverified, onClear, readSequence, readWindow, reconcileBlock, recordRead, resolveToken, scanWindow, recordedSelector, settleReads, snapshotOf, snapshotToken, StaleIndexError, wideElements, windowsFor, withSettled } from "./windows.js";
import { fallbackBlock, noteFallback, noteInput, sendBlock, wouldSend } from "./guards.js";
import { type Change, discardVisual, escalatable, forgetForeground, foregroundPolicy, guardDelivery, learnedForeground, rememberForeground, rung, userIdle } from "./escalate.js";
import { goalObservation, type GoalObservation } from "./goal-observation.js";
import { maxCandidates, pickDecision } from "./decision.js";
import { attachTimings, timed, withTimings } from "./metrics.js";
import { callQuiet, runStepsQuiet } from "./pacing.js";
import { actionable, blockedTarget, labelOf, matchesSelector, selectorOf, shortlist, supportedFor } from "./decision-targets.js";
import { stepLabel, type Progress } from "./progress.js";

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
	const result = await callTool("list_apps", {}, { signal, raw: true });
	checkResult(result);
	const listed = Array.isArray(result.details.apps) ? result.details.apps as Array<{ pid: number; bundle_id: string }> : [];
	return [...new Map(listed.filter((app) => app.pid > 0 && app.bundle_id).map((app) => [app.pid, app])).values()];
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

function actionError(error: string, dispatched = false, code?: string): CuaResult {
	return { content: [{ type: "text", text: error }], details: { error, dispatched, ...(code && { code }) }, isError: true };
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
	discardVisual();
	let result: CuaResult;
	try {
		result = await callTool("run_steps", {
			pid, window_id,
			steps: [{ tool, args: { pid, window_id, element_token: token, post_action_wait: "none", ...(value !== undefined && { value }) },
				...(goal.expect && { expect: [goal.expect] }) }],
			observe: { include_screenshot: false, since: null, ...(goal.requireComplete && { max_elements: wideElements }) },
		}, options);
	} catch (error) {
		markUnverified(pid, tool, knownOffSpace(pid), { windowId: window_id, index: goal.element_index, reason: "lost" });
		throw error;
	}
	const { steps, observation } = result.details as {
		steps?: { ok?: boolean; message?: string; phase?: string }[];
		observation?: { ok?: boolean; state?: Record<string, unknown> };
	};
	// Only the post-action check failed. Never resend the mutation: inspect
	// its observation locally (or perform one recovery read if missing).
	goal.expectMissed = !!goal.expect && Array.isArray(steps) && steps.length === 1 && steps[0]?.ok === false && steps[0].phase === "expect";
	if (result.isError && !goal.expectMissed) return result;
	if (!goal.expectMissed && (result.details.ok === false || !Array.isArray(steps) || steps.length !== 1 || steps[0]?.ok !== true)) {
		return actionError(steps?.[0]?.message || "Driver did not confirm the fused action.");
	}
	const state = observation?.state;
	if (observation?.ok && state?.pid === pid && state.window_id === window_id) {
		const read = recordRead(pid, window_id, { details: state, content: [] }, {});
		if (!goal.requireComplete || (read.diff === undefined && state.truncated !== true &&
			typeof state.tree_markdown === "string" && typeof state.snapshot_id === "string")) {
			goal.nodes = read.nodes;
			goal.snapshotId = typeof state.snapshot_id === "string" ? state.snapshot_id : undefined;
		}
	}
	if (goal.expectMissed) return { content: [{ type: "text", text: "Action dispatched; expected control not verified." }], details: { attempted_unverified: true } };
	const details = { completed: 1 };
	return { content: [{ type: "text", text: "Driver completed one action." }], details, structuredContent: details };
}

export function otherTarget(listed: Selector | undefined, index: number | undefined, summary: unknown): string | undefined {
	if (!listed || index === undefined || typeof summary !== "string") return;
	const hit = new RegExp(`\\[${index}\\] (AX\\w+)(?: "([^"]*)")?`).exec(summary);
	if (!hit) return;
	const name = listed.title ?? listed.label ?? listed.identifier ?? "";
	const got = hit[2]?.trim().toLowerCase() ?? "";
	const want = name.trim().toLowerCase();
	const sameName = !got || !want || got.includes(want) || want.includes(got);
	if (hit[1] === listed.role && sameName) return;
	return `⚠ The driver acted on [${index}] ${hit[1]}${hit[2] ? ` "${hit[2]}"` : ""}, but your last read listed [${index}] as ${listed.role} "${name}". The rows moved under that index, so this may have hit another control. It is treated as unverified: check the window title and the tree below before any further input, and do not type or send until they show the target you meant.`;
}

async function dispatch(name: string, wire: Args, options: { signal?: AbortSignal; timeout?: number }, args: Args = wire, idleChecked = false): Promise<CuaResult> {
	const interrupted = await guardDelivery([args], options.signal, idleChecked);
	if (interrupted) return actionError(interrupted);
	const mutating = mutatingTools.has(name) && typeof wire.pid === "number";
	const target = { windowId: typeof wire.window_id === "number" ? wire.window_id : undefined, index: typeof args.element_index === "number" ? args.element_index : undefined };
	const listed = mutating && target.windowId !== undefined && target.index !== undefined ? recordedSelector(wire.pid as number, target.windowId, target.index) : undefined;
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
		const moved = otherTarget(listed, target.index, result.details.summary);
		if (isUnverified(result.details) || moved) {
			markUnverified(wire.pid as number, name, result.details.on_current_space === false || knownOffSpace(wire.pid as number), { ...target, details: result.details, hold: moved ? true : result.details.effect === "suspected_noop" && canEscalate(name, args) ? false : undefined });
		}
		if (moved) result = withSettled({ ...result, details: { ...result.details, target_mismatch: moved } }, undefined, [moved]);
	}
	return result;
}

export const composite = new AsyncLocalStorage<true>();
export interface Before { observedAt?: number; title?: string; signature?: string; loose?: string; listed?: Selector; offSpace: boolean }

export function beforeOf(pid: unknown, window: unknown, index?: unknown): Before {
	const snap = typeof pid === "number" && typeof window === "number" ? snapshotOf(pid, window) : undefined;
	return { observedAt: snap?.observedAt, title: snap?.windowTitle, signature: snap?.signature, loose: snap?.loose, listed: typeof index === "number" ? snap?.selectors.get(index) : undefined, offSpace: typeof pid === "number" && knownOffSpace(pid) };
}

export function changeSince(before: Before, pid: number, window: number): Change {
	const now = snapshotOf(pid, window);
	if (!now) return "unknown";
	if (now.windowTitle !== before.title) return "changed";
	if (before.signature && !/^(?:changed|unknown):/.test(before.signature) && now.signature === before.signature) return "strict";
	if (before.loose === undefined || now.loose === undefined) return "unknown";
	return now.loose === before.loose ? "loose" : "changed";
}

export function liveIndex(pid: number, window: number, listed: Selector): number | undefined {
	const name = listed.title ?? listed.label ?? listed.identifier;
	const hits = [...(snapshotOf(pid, window)?.selectors ?? [])].filter(([, selector]) => selector.role === listed.role && (selector.title ?? selector.label ?? selector.identifier) === name);
	return hits.length === 1 ? hits[0][0] : undefined;
}

export function canEscalate(name: string, args: Args): boolean {
	return escalatable.has(name) && foregroundPolicy() !== "never" && args.delivery_mode !== "foreground" && args.x === undefined && args.y === undefined &&
		typeof args.pid === "number" && typeof args.window_id === "number" && (name !== "click" || typeof args.element_index === "number") && !composite.getStore() && !wouldSend(name, args);
}

function routeRole(name: string, before: Before): string | undefined {
	return before.listed?.role ?? (name === "click" ? undefined : "key");
}

function signalled(details: Record<string, unknown>): boolean {
	const escalation = details.escalation as { target?: unknown } | undefined;
	return details.effect === "suspected_noop" || escalation?.target === "foreground";
}

const askFirst = (name: string) => `Do not repeat the background ${name}: ask the user before one foreground ${name}.`;

async function foregroundRung(name: string, result: CuaResult, read: CuaResult, args: Args, before: Before, options: { signal?: AbortSignal; timeout?: number }): Promise<CuaResult | undefined> {
	const pid = args.pid as number, window = args.window_id as number;
	if (!canEscalate(name, args) || reconcileBlock(pid)) return;
	const step = rung({ tool: name, policy: foregroundPolicy(), foreground: false, send: false, composite: false, signalled: signalled(result.details), change: changeSince(before, pid, window) });
	if (step === "none") return;
	const next: Args = { ...args, delivery_mode: "foreground" };
	delete next.snapshot_id;
	let on = "";
	if (typeof args.element_index === "number") {
		const index = before.listed && liveIndex(pid, window, before.listed);
		if (!before.listed || index === undefined) return;
		next.element_index = index;
		on = ` on ${before.listed.role} "${before.listed.title ?? before.listed.label ?? before.listed.identifier}"`;
	}
	const unchanged = `The background ${name}${on} did not change the window (same title and controls).`;
	if (step === "ask" || fallbackBlock(name, next)) return withSettled(result, read, [`${unchanged} ${askFirst(name)}`]);
	if (!await userIdle(options.signal, before.observedAt)) return withSettled(result, read, [`${unchanged} It was not repeated in the foreground because the user is using the keyboard or mouse. Tell the user, or try once more later; do not repeat the background ${name}.`]);
	let wire: Args;
	try {
		({ wire } = wireArgs(next));
	} catch {
		return;
	}
	const second = await dispatch(name, wire, options, next, true);
	const sent = `${unchanged} The user was idle, so it was sent once more in the foreground (the driver fronts the window, acts, then restores the app that was in front).`;
	if (second.isError) {
		const why = second.content.find((part) => part.type === "text");
		return withSettled(result, read, [`${sent} That failed: ${why?.type === "text" ? why.text.slice(0, 300) : "driver error"}. Do not retry: tell the user.`]);
	}
	let after = await settleReads(pid, window, options.signal);
	if (!after) {
		await sleep(250, undefined, { signal: options.signal });
		after = await readWindow(pid, window, options.signal, { query: snapshotOf(pid, window)?.query });
	}
	const change = changeSince(before, pid, window);
	const worked = change === "changed";
	if (worked) await rememberForeground(pid, name, routeRole(name, before), before.offSpace, options.signal);
	const title = snapshotOf(pid, window)?.windowTitle;
	const line = worked
		? `${sent} The window changed${title && title !== before.title ? ` (title is now "${title}")` : ""}: check in the tree below that it is what you intended.`
		: `${sent} The window still did not change. Do not try again: tell the user what you could not do.`;
	return withSettled({ ...result, details: { ...result.details, escalated: { to: "foreground", changed: worked } } }, after, [line]);
}

async function settled(name: string, result: CuaResult, args: Args, before: Before, options: { signal?: AbortSignal; timeout?: number }): Promise<CuaResult> {
	if (result.isError || typeof args.pid !== "number" || composite.getStore()) return result;
	const pid = args.pid;
	const window = typeof args.window_id === "number" ? args.window_id : undefined;
	if (result.details.target_mismatch) {
		const listedWindows = await callTool("list_windows", { pid }, { signal: options.signal }).catch(() => undefined);
		const title = listedWindows && !listedWindows.isError ? windowsFor(listedWindows.details, pid).find((w) => w.window_id === window)?.title : undefined;
		return withSettled(result, undefined, [title ? `Window title now: "${title}". Read the window before any further input.` : "Read the window before any further input."]);
	}
	const read = await settleReads(pid, window, options.signal);
	const out = withSettled(result, read);
	if (!read || read.isError || !isUnverified(result.details)) return out;
	const escalated = await foregroundRung(name, result, read, args, before, options);
	if (escalated) return escalated;
	return result.details.effect === "suspected_noop" && canEscalate(name, args)
		? withSettled(result, read, [`The driver reported that this ${name} probably did nothing. ${askFirst(name)}`]) : out;
}

export function inputBlock(name: string, args: Args): string | undefined {
	if (!mutatingTools.has(name)) return;
	return reconcileBlock(args.pid) ?? sendBlock(name, args) ?? fallbackBlock(name, args);
}

export async function performAction(name: string, args: Args, options: { signal?: AbortSignal; timeout?: number }): Promise<CuaResult> {
	const active = recording;
	const goal = goalObservation.getStore();
	let token: string | undefined;
	let wire: Args;
	try {
		({ wire, token } = wireArgs(args));
	} catch (error) {
		const stale = error instanceof StaleIndexError && !active && goal && actionMatches(goal, name, args) && !goal.dispatched;
		return actionError(error instanceof Error ? error.message : String(error), false,
			stale ? "stale_before_dispatch" : undefined);
	}
	const blocked = inputBlock(name, args);
	if (blocked) return actionError(blocked);
	if (!active) {
		if (goal && actionMatches(goal, name, args)) {
			if (goal.dispatched) return actionError("The goal action was already dispatched.");
			if (token !== goal.token) return actionError("AX snapshot changed before the approved goal action.", false, "stale_before_dispatch");
			if (token) return fusedAction(goal, token, options);
		}
		const before = beforeOf(args.pid, args.window_id, args.element_index);
		const role = routeRole(name, before);
		if (canEscalate(name, args) && foregroundPolicy() === "idle" && !fallbackBlock(name, { ...args, delivery_mode: "foreground" }) &&
			await learnedForeground(args.pid as number, name, role, before.offSpace, options.signal) && await userIdle(options.signal, before.observedAt)) {
			const direct = { ...args, delivery_mode: "foreground" };
			const first = await settled(name, await dispatch(name, wireArgs(direct).wire, options, direct, true), direct, before, options);
			const still = !first.isError && isUnverified(first.details) && ["strict", "loose"].includes(changeSince(before, args.pid as number, args.window_id as number));
			if (still) await forgetForeground(args.pid as number, name, role, before.offSpace, options.signal);
			return withSettled(first, undefined, [`Sent in the foreground: a background ${name} on ${role === "key" ? "this app's window" : role} has not worked in this app before (~/.pi/cua-routes.json).${still ? " The window did not change this time either, so that route was dropped. Do not repeat it: tell the user." : ""}`]);
		}
		return settled(name, await dispatch(name, wire, options, args), args, before, options);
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
			// The driver reports canonical paths (on macOS /tmp is /private/tmp).
			dir = await realpath(dir);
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
	const reported = typeof state.details.output_dir === "string"
		? await realpath(state.details.output_dir).catch(() => state.details.output_dir)
		: undefined;
	if (reported !== active.dir || !(state.details.enabled || state.details.recording)) {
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
export async function replayLegacy(path: string, delay: number, validate: ValidateAction, signal?: AbortSignal): Promise<CuaResult> {
	if (recording) throw new Error("Stop the active recording before replay.");
	const dir = directory(path);
	const turns = (await readdir(dir)).filter((name) => name.startsWith("turn-")).sort();
	const actions: Array<{ tool: string; args: Args }> = [];
	if (!turns.length) throw new Error("No recorded turns found.");
	for (const turn of turns) {
		const action = JSON.parse(await readFile(join(dir, turn, "action.json"), "utf8"));
		if (!action.arguments || "element_index" in action.arguments) throw new Error("Re-record indexed actions to create skill.json.");
		const tool = String(action.tool ?? action.name);
		validate(`cua_${tool}`, action.arguments);
		actions.push({ tool, args: action.arguments });
	}
	for (const [i, { tool, args }] of actions.entries()) {
		signal?.throwIfAborted();
		if (i && delay) await sleep(delay, undefined, { signal });
		const interrupted = await guardDelivery([args], signal);
		if (interrupted) throw new Error(`Legacy replay stopped at step ${i + 1}: ${interrupted}`);
		let result: CuaResult;
		try {
			result = await callTool(tool, args, { signal, timeout: 60_000 });
		} catch (error) {
			throw new Error(`Legacy replay stopped at step ${i + 1} of ${actions.length} (${tool}): ${error instanceof Error ? error.message : error}. That step may have run: check the window before retrying.`);
		}
		if (result.isError) {
			const part = result.content.find((item) => item.type === "text");
			throw new Error(`Legacy replay stopped at step ${i + 1} of ${actions.length} (${tool}): ${part?.type === "text" ? part.text : "driver error"}. ${i} steps ran before it.`);
		}
	}
	const details = { completed: actions.length };
	return { content: [{ type: "text", text: `Replayed ${actions.length} recorded actions. Check the window: legacy replay does not verify its result.` }], details, structuredContent: details };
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

export async function replay(path: string, params: Record<string, string>, delay: number, validate: ValidateAction, signal?: AbortSignal, smart = false, progress?: Progress): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => replayInner(path, params, delay, validate, signal, smart, progress));
	return attachTimings(value, timings);
}

async function replayInner(path: string, params: Record<string, string>, delay: number, validate: ValidateAction, signal?: AbortSignal, smart = false, progress?: Progress): Promise<CuaResult> {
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
	// One-shot handoff only, never a general cache of actionable indices.
	let successor: { pid: number; window_id: number; seq: number; index: number; snapshotId: string } | undefined;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		const handoff = successor;
		successor = undefined;
		signal?.throwIfAborted();
		if (i && delay) await sleep(delay, undefined, { signal });
		progress?.(`step ${i + 1}/${steps.length}: ${stepLabel(step.tool, {})}`);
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
					progress?.(`steps ${i + 1}-${i + run.length}/${steps.length}: set ${run.length} values`);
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
					if (!Array.isArray(details.steps) || details.steps.length !== run.length || details.steps.some((entry) => entry?.ok !== true || isUnverified(entry)) || isUnverified(batchResult.details)) {
						throw new Error(details.steps?.find((entry) => entry?.ok !== true)?.message ?? "Batched field write was not confirmed.");
					}
					const state = details.observation?.state;
					if (details.observation?.ok && state?.pid === pid && state?.window_id === window_id) {
						const read = recordRead(pid, window_id, { details: state, content: [] }, {});
						const snap = snapshotOf(pid, window_id);
						const next = steps[i + run.length];
						if (next?.selector && next.bundle_id === step.bundle_id && next.window_title === step.window_title &&
							!blockedTarget(next.selector) && !knownOffSpace(pid) && state.on_current_space !== false && !state.off_space_staleness &&
							!state.truncated && read.diff === undefined && typeof state.tree_markdown === "string" &&
							snap?.snapshotId && snap.snapshotId !== writeRead.details.snapshot_id &&
							(!snap.windowTitle || !next.window_title || snap.windowTitle === next.window_title)) {
							const hits = read.nodes.filter(node => node.index !== undefined && matchesSelector(node, next.selector!));
							if (hits.length === 1 && actionable(hits[0]) && !blockedTarget(hits[0])) {
								successor = { pid, window_id, seq: snap.seq, snapshotId: snap.snapshotId, index: hits[0].index! };
							}
						}
					}
					i += run.length - 1;
					continue;
				}
			}
			const args: Args = { ...step.args, pid };
			if (handoff && handoff.pid === pid && handoff.window_id === window_id && handoff.seq === readSequence() &&
				snapshotOf(pid, window_id)?.snapshotId === handoff.snapshotId) {
				args.window_id = window_id;
				args.element_index = handoff.index;
				args.snapshot_id = handoff.snapshotId;
			} else if (step.selector) {
				const { result, nodes } = await scanWindow(pid, window_id, signal);
				checkResult(result);
				args.window_id = window_id;
				try {
					args.element_index = resolveSelector(nodes, step.selector);
				} catch (error) {
					if (!smart) throw error;
					if (++decisionAttempts > 5) throw new Error("Smart replay reached its decision limit.");
					progress?.(`step ${i + 1}/${steps.length}: asking Zen to choose`);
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
