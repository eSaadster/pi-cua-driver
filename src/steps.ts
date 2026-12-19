import { axResult, compactAX } from "./ax.js";
import { callTool, type CuaResult } from "./client.js";
import { noteFallback, noteInput } from "./guards.js";
import { attachTimings, recordTiming, withTimings } from "./metrics.js";
import { runStepsQuiet } from "./pacing.js";
import { inputBlock, isRecording, mutatingTools, wireArgs } from "./trajectory.js";
import { confirmSpace, knownOffSpace, markUnverified, recordRead, unverifiedReason, withNotes } from "./windows.js";

type Args = Record<string, unknown>;
export interface Step {
	tool: string;
	args?: Args;
	expect?: Args[];
	wait_for?: Args;
	timeout_ms?: number;
}
export interface RunSteps {
	pid: number;
	window_id: number;
	steps: Step[];
	observe?: Args | null;
	delivery_mode?: "background" | "foreground";
	foreground_fallback?: boolean;
	delay_ms?: number;
	session?: string;
}

function error(text: string, details: Args = {}): CuaResult {
	return { content: [{ type: "text", text }], details: { error: text, ...details }, isError: true };
}

function flatLine(text: string): string {
	return text.replace(/\r?\n/g, "\\n");
}

function unsupported(result: CuaResult, tool: string): CuaResult | undefined {
	const text = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
	if (result.isError && /unknown tool|no such tool|tool not found|not a known tool|unsupported tool/i.test(text)) {
		return error(`This cua-driver does not support ${tool}. Update cua-driver (0.76 or newer), or use cua_batch and cua_get_window_state.`, { dispatched: false });
	}
}

/**
 * The driver's native batch: ordered actions, optional wait_for/expect checks and
 * one observation read in a single request. Indices become live-snapshot tokens
 * here; a stale index refuses the whole batch before any input is sent.
 */
export async function runSteps(params: RunSteps, signal?: AbortSignal): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => runStepsInner(params, signal));
	return attachTimings(value, timings);
}

async function runStepsInner(params: RunSteps, signal?: AbortSignal): Promise<CuaResult> {
	const { pid, window_id, steps, observe, ...rest } = params;
	if (isRecording()) return error("Stop the recording before cua_run_steps: recorded workflows need one action per call.", { dispatched: false });
	const stepArgs: Args[] = steps.map(({ args = {} }) => {
		const stepPid = args.pid ?? pid;
		const stepWindow = args.window_id ?? (stepPid === pid ? window_id : undefined);
		return { ...args, pid: stepPid, ...(stepWindow !== undefined && { window_id: stepWindow }) };
	});
	const sends = steps.filter((_, i) => isSend(steps, stepArgs, i));
	if (sends.length > 1) return error("Blocked: this call has more than one step that can send (Return in a composer or a Send button). Send once, read the result, then decide.", { dispatched: false });
	for (const [i, step] of steps.entries()) {
		const blocked = inputBlock(step.tool, stepArgs[i]);
		if (blocked) return error(steps.length > 1 ? `Step ${i + 1} (${step.tool}): ${blocked}` : blocked, { dispatched: false, failed_step: i + 1 });
	}
	let wireSteps: Args[];
	try {
		wireSteps = steps.map(({ tool, args: _args, ...checks }, i) => ({ tool, args: wireArgs(stepArgs[i]).wire, ...checks }));
	} catch (err) {
		return error(err instanceof Error ? err.message : String(err), { dispatched: false });
	}
	const observation: Args | undefined = observe === null ? undefined : { ...(observe ?? {}), include_screenshot: false };
	let result: CuaResult;
	try {
		result = await runStepsQuiet(wireSteps, (sent) => callTool("run_steps", {
			pid, window_id, steps: sent, ...(observation && { observe: observation }), ...rest,
		}, { signal, timeout: 65_000 }));
	} catch (err) {
		signal?.throwIfAborted();
		// The request may have run. Never resend it: the next input waits for a read.
		markUnverified(pid, "run_steps", knownOffSpace(pid), { windowId: window_id, reason: "lost" });
		return error(`The run_steps reply was lost after dispatch (${err instanceof Error ? err.message : err}). Some steps may have run. Read the window before any further input.`);
	}
	const missing = unsupported(result, "run_steps");
	if (missing) return missing;
	if (result.isError) return result;
	const details = result.details as Args & { steps?: Array<Args & { ok?: boolean; message?: string }>; observation?: { ok?: boolean; state?: Args } };
	const reported = Array.isArray(details.steps) ? details.steps : [];
	const okCount = reported.filter((step) => step?.ok === true).length;
	const failed = reported.find((step) => step?.ok !== true);
	for (const [i, step] of reported.entries()) {
		if (!steps[i] || !mutatingTools.has(steps[i].tool)) continue;
		noteInput(steps[i].tool, stepArgs[i]);
		noteFallback(steps[i].tool, stepArgs[i], step ?? {});
	}
	const flagged = reported.find((step) => unverifiedReason(step ?? {})) ?? (unverifiedReason(details) ? details : undefined);
	const unverified = flagged !== undefined;
	if (flagged) {
		const at = reported.indexOf(flagged as never);
		const index = at >= 0 ? stepArgs[at]?.element_index : undefined;
		markUnverified(pid, "run_steps", knownOffSpace(pid), { windowId: window_id, index: typeof index === "number" ? index : undefined, details: flagged });
	}
	const lines = [`run_steps: ${okCount}/${steps.length} steps ok${failed ? `; stopped at step ${reported.indexOf(failed) + 1}: ${failed.message ?? "failed"}` : ""}.`];
	const checked = (step: Args | undefined) => Array.isArray(step?.expect) && step.expect.length > 0 && step.expect.every((check: Args) => check?.ok === true);
	const proven = unverified && reported.filter((step) => unverifiedReason(step ?? {})).every(checked) && !unverifiedReason(details);
	if (proven) lines.push("The driver could not confirm the input itself, but the expect checks on it passed (below). That is the proof for this write: a web text area's tree row often shows no value, so another read or verify call will not add to it. Go on, unless the observed row is not the control you wrote to.");
	else if (unverified) lines.push("Some steps were sent but not verified. Confirm their effect from the observation or a new read before further input.");
	for (const [i, step] of reported.entries()) {
		for (const check of Array.isArray(step?.expect) ? step.expect as Args[] : []) {
			const verdict = check?.ok === true ? "passed" : check?.ok === false ? "FAILED" : "unknown";
			const what = typeof check?.check === "string" ? check.check : JSON.stringify(check);
			lines.push(`step ${i + 1} expect ${verdict}: ${what}${typeof check?.observed === "string" ? `; observed: ${flatLine(check.observed)}` : ""}`);
		}
	}
	const state = details.observation?.state;
	let out: CuaResult = { content: [], details: { ...details, ok_steps: okCount, failed_step: failed ? reported.indexOf(failed) + 1 : undefined } };
	if (details.observation?.ok && state && (typeof state.tree_markdown === "string" || typeof state.tree_diff === "string")) {
		const statePid = typeof state.pid === "number" ? state.pid : pid;
		const stateWindow = typeof state.window_id === "number" ? state.window_id : window_id;
		const query = typeof observation?.query === "string" ? observation.query : undefined;
		const read = { content: [], details: state } as CuaResult;
		await confirmSpace(statePid, stateWindow, state, signal);
		const { nodes, diff, notes } = recordRead(statePid, stateWindow, read, { query, role: "observation", since: observation?.since !== null });
		const started = performance.now();
		const body = diff ?? compactAX(nodes, query);
		recordTiming("compact", performance.now() - started);
		out = withNotes(axResult(out, body, { pid: statePid, window_id: stateWindow, snapshot_id: state.snapshot_id, ui_tree_revision: state.ui_tree_revision, on_current_space: state.on_current_space, off_space_staleness: state.off_space_staleness, query, ax_role: "observation" }), notes);
	} else if (observation) {
		lines.push("No observation was returned. Read the window before further input.");
	}
	const body = out.content.find((part) => part.type === "text");
	out.content = [{ type: "text", text: [...lines, ...(body?.type === "text" ? [body.text] : [])].join("\n") }];
	out.isError = !!failed;
	return out;
}

const sendKey = /^(?:return|enter|kp_enter|keypad_enter)$/i;
const sendButton = /^(?:send|send now|send message|post|reply)$/i;

function isSend(steps: Step[], stepArgs: Args[], i: number): boolean {
	const { tool } = steps[i];
	const args = stepArgs[i];
	if (tool === "press_key") return typeof args.key === "string" && sendKey.test(args.key) && !(Array.isArray(args.modifiers) && args.modifiers.some((m) => /^(?:shift|option|alt)$/i.test(String(m))));
	if (tool === "hotkey") return Array.isArray(args.keys) && args.keys.some((k) => sendKey.test(String(k))) && !args.keys.some((k) => /^(?:shift|option|alt)$/i.test(String(k)));
	return tool === "click" && typeof args.name === "string" && sendButton.test(args.name.trim());
}

/** Deterministic predicates the driver checks against one window. "unknown" is never success. */
export async function verifyState(params: { pid: number; window_id: number; expect: Args[]; session?: string }, signal?: AbortSignal): Promise<CuaResult> {
	const result = await callTool("verify_state", params, { signal, timeout: 20_000 });
	const missing = unsupported(result, "verify_state");
	if (missing) return missing;
	if (result.isError) return result;
	const details = result.details as Args & { predicates?: Array<Args & { status?: string }>; status?: string; satisfied?: boolean };
	const statuses = (details.predicates ?? []).map((p) => p?.status).filter((s): s is string => typeof s === "string");
	const overall = typeof details.status === "string" ? details.status
		: statuses.length && statuses.every((s) => s === "satisfied") ? "satisfied"
		: statuses.includes("unsatisfied") ? "unsatisfied" : "unknown";
	const note = overall === "satisfied" ? "All predicates hold." : overall === "unsatisfied" ? "At least one predicate does not hold." : "Unknown: this is not success. Read the window or use another check.";
	return { ...result, content: [{ type: "text", text: `verify_state: ${overall}. ${note}\n${JSON.stringify(details)}` }], details: { ...details, overall } };
}
