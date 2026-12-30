import { axResult, compactAX } from "./ax.js";
import { callTool, type CuaResult } from "./client.js";
import { noteFallback, noteInput, sendButton } from "./guards.js";
import { blockedTarget, sensitiveTerms } from "./decision-targets.js";
import { attachTimings, recordTiming, withTimings } from "./metrics.js";
import { runStepsQuiet } from "./pacing.js";
import { stepLabel, type Progress } from "./progress.js";
import { beforeOf, changeSince, inputBlock, isRecording, liveIndex, mutatingTools, otherTarget, wireArgs } from "./trajectory.js";
import { escalatable, foregroundPolicy, guardDelivery, learnedForeground, rememberForeground, rung, userIdle } from "./escalate.js";
import { confirmSpace, knownOffSpace, markUnverified, readWindow, reconcileBlock, recordRead, settleReads, snapshotOf, unverifiedReason, wideElements, withNotes, withSettled } from "./windows.js";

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

export function unsupported(result: CuaResult, tool: string): CuaResult | undefined {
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
export async function runSteps(params: RunSteps, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => runStepsInner(params, signal, progress));
	return attachTimings(value, timings);
}

async function runStepsInner(params: RunSteps, signal?: AbortSignal, progress?: Progress, escalated = false): Promise<CuaResult> {
	const { pid, window_id, steps, observe, ...rest } = params;
	if (isRecording()) return error("Stop the recording before cua_run_steps: recorded workflows need one action per call.", { dispatched: false });
	const stepArgs: Args[] = steps.map(({ args = {} }) => {
		const stepPid = args.pid ?? pid;
		const stepWindow = args.window_id ?? (stepPid === pid ? window_id : undefined);
		return { ...args, pid: stepPid, ...(stepWindow !== undefined && { window_id: stepWindow }) };
	});
	const sends = steps.filter((_, i) => isSend(steps, stepArgs, i));
	if (sends.length > 1) return error("Blocked: this call has more than one step that can send (Return in a composer or a Send button). Send once, read the result, then decide.", { dispatched: false });
	const plan = planBlock(steps);
	if (plan) return error(plan.message, { dispatched: false, failed_step: plan.step });
	const ahead = steps.some((step) => named(step.args ?? {}));
	if (ahead && sends.length) return error("Blocked: a send cannot share a call with steps addressed by name. Plan up to the send, read the result, then send by element_index.", { dispatched: false });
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
	const listed = stepArgs.map((args) => typeof args.pid === "number" && typeof args.window_id === "number" && typeof args.element_index === "number"
		? snapshotOf(args.pid, args.window_id)?.selectors.get(args.element_index) : undefined);
	const before = beforeOf(pid, window_id);
	const queryBefore = snapshotOf(pid, window_id)?.query;
	if (!escalated && rest.delivery_mode !== "foreground" && foregroundPolicy() === "idle" && !sends.length) {
		let known = false;
		for (const [i, role] of listed.entries()) known ||= !!role && escalatable.has(steps[i].tool) && await learnedForeground(pid, steps[i].tool, role.role, before.offSpace, signal);
		if (known && await userIdle(signal, before.observedAt)) {
			const direct = await runStepsInner({ ...params, delivery_mode: "foreground" }, signal, progress, true);
			const text = direct.content.find((part) => part.type === "text");
			return { ...direct, content: [{ type: "text", text: `Sent in the foreground: background input to this control type has not worked in this app before (~/.pi/cua-routes.json).\n${text?.type === "text" ? text.text : ""}` }] };
		}
	}
	const interrupted = await guardDelivery(stepArgs.map(args => ({
		...args, ...(rest.delivery_mode === "foreground" && { delivery_mode: "foreground" }),
		...(rest.foreground_fallback && { foreground_fallback: true }),
	})), signal, escalated);
	if (interrupted) return error(interrupted, { dispatched: false });
	const shown = typeof observe?.query === "string" && observe.query.trim() ? observe.query.trim() : undefined;
	const { query: _query, ...observed } = observe ?? {};
	const observation: Args | undefined = observe === null ? undefined
		: { ...(ahead && { since: null }), ...observed, ...(shown && { since: null, max_elements: observed.max_elements ?? wideElements }), include_screenshot: false };
	progress?.(`driver running ${steps.length === 1 ? "1 step" : `${steps.length} steps`}: ${steps.map(({ tool }, i) => stepLabel(tool, stepArgs[i], stepArgs[i].pid, stepArgs[i].window_id)).join(", ")}`);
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
	if (result.isError && !Array.isArray(result.details?.steps)) return result;
	const details = result.details as Args & { steps?: Array<Args & { ok?: boolean; message?: string }>; observation?: { ok?: boolean; state?: Args } };
	const reported = Array.isArray(details.steps) ? details.steps : [];
	const okCount = reported.filter((step) => step?.ok === true).length;
	const failed = reported.find((step) => step?.ok !== true);
	const sent = (i: number) => !!steps[i] && mutatingTools.has(steps[i].tool) && !notSent(reported[i]);
	for (const [i, step] of reported.entries()) {
		if (!sent(i) || named(stepArgs[i])) continue;
		noteInput(steps[i].tool, stepArgs[i]);
		noteFallback(steps[i].tool, stepArgs[i], step ?? {});
	}
	progress?.(reported.map((step, i) => `step ${i + 1} ${step?.ok === true ? "ok" : "failed"}`).join(", ") || "driver reported no steps");
	const flagged = reported.find((step) => unverifiedReason(step ?? {})) ?? (unverifiedReason(details) ? details : undefined);
	const unverified = flagged !== undefined;
	if (flagged) {
		const at = reported.indexOf(flagged as never);
		const index = at >= 0 ? stepArgs[at]?.element_index : undefined;
		markUnverified(pid, "run_steps", knownOffSpace(pid), { windowId: window_id, index: typeof index === "number" ? index : undefined, details: flagged });
	}
	const phase = typeof failed?.phase === "string" ? ` (${failed.phase})` : "";
	const lines = [`run_steps: ${okCount}/${steps.length} steps ok${failed ? `; stopped at step ${reported.indexOf(failed) + 1}${phase}: ${failed.message ?? "failed"}` : ""}.`];
	if (failed && ahead) lines.push(`Steps after step ${reported.indexOf(failed) + 1} were not run. Re-plan from the tree below.`);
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
		const query = shown;
		const read = { content: [], details: state } as CuaResult;
		await confirmSpace(statePid, stateWindow, state, signal);
		const { nodes, diff, notes } = recordRead(statePid, stateWindow, read, { query, role: "observation", since: observation?.since !== null });
		const started = performance.now();
		const body = diff ?? compactAX(nodes, query);
		recordTiming("compact", performance.now() - started);
		out = withNotes(axResult(out, body, { pid: statePid, window_id: stateWindow, snapshot_id: state.snapshot_id, ui_tree_revision: state.ui_tree_revision, on_current_space: state.on_current_space, off_space_staleness: state.off_space_staleness, query, ax_role: "observation" }), notes);
	} else if (failed) {
		const fresh = await readWindow(pid, window_id, signal, { role: "recovery" });
		out = { ...out, content: fresh.content, details: { ...out.details, recovery: fresh.details } };
	} else if (observation) {
		lines.push("No observation was returned. Read the window before further input.");
	}
	for (const [i, step] of reported.entries()) {
		if (!sent(i) || !named(stepArgs[i])) continue;
		const hit = typeof step?.message === "string" ? acted.exec(step.message) : null;
		if (hit && (blockedTarget({ role: hit[1], title: hit[2] }) || sendButton.test(hit[2].trim()))) {
			markUnverified(pid, "run_steps", knownOffSpace(pid), { windowId: window_id, hold: true });
			lines.push(`Step ${i + 1} named "${stepArgs[i].name}" but acted on ${hit[1]} "${hit[2]}", a sensitive control. Read the window and check what it did before any further input.`);
		}
		const index = observedIndex(pid, window_id, stepArgs[i]);
		const args = index === undefined ? stepArgs[i] : { ...stepArgs[i], element_index: index };
		noteInput(steps[i].tool, args);
		noteFallback(steps[i].tool, args, reported[i] ?? {});
	}
	for (const [i, step] of reported.entries()) {
		const moved = sent(i) ? otherTarget(listed[i], stepArgs[i].element_index as number | undefined, step?.message) : undefined;
		if (!moved) continue;
		markUnverified(pid, "run_steps", knownOffSpace(pid), { windowId: window_id, hold: true });
		lines.push(`Step ${i + 1}: ${moved}`);
	}
	const settledRead = await settleReads(pid, window_id, signal, progress);
	if (settledRead) out = withSettled({ ...out, content: [] }, settledRead);
	const failedAt = failed ? reported.indexOf(failed) : -1;
	const remaining = failedAt >= 0 ? steps.slice(failedAt) : [];
	if (failed?.phase === "expect" && !escalated && stepArgs[failedAt]?.x === undefined && stepArgs[failedAt]?.y === undefined && !reconcileBlock(pid) && remaining.slice(1).every((step) => step.args?.element_index === undefined)) {
		await readWindow(pid, window_id, signal, { query: queryBefore });
		const first = { ...(remaining[0].args ?? {}) };
		const index = first.element_index === undefined ? undefined : listed[failedAt] && liveIndex(pid, window_id, listed[failedAt]!);
		const step = rung({ tool: remaining[0].tool, policy: foregroundPolicy(), foreground: params.delivery_mode === "foreground", send: remaining.some((_, i) => isSend(steps, stepArgs, failedAt + i)),
			composite: false, signalled: true, change: changeSince(before, pid, window_id) });
		if (step !== "none" && (first.element_index === undefined || index !== undefined)) {
			const head = `Step ${failedAt + 1}'s expectation was not met and the window did not change (same title and controls).`;
			if (step === "ask") {
				lines.push(`${head} Ask the user before one foreground retry; do not repeat it in the background.`);
			} else if (!await userIdle(signal, before.observedAt)) {
				lines.push(`${head} It was not re-sent in the foreground because the user is using the keyboard or mouse. Tell the user, or try once more later.`);
			} else {
				if (index !== undefined) first.element_index = index;
				progress?.(`re-sending step ${failedAt + 1} in the foreground`);
				const again = await runStepsInner({ ...params, steps: [{ ...remaining[0], args: first }, ...remaining.slice(1)], delivery_mode: "foreground" }, signal, progress, true);
				const text = again.content.find((part) => part.type === "text");
				if (!again.isError) await rememberForeground(pid, remaining[0].tool, listed[failedAt]?.role, before.offSpace, signal);
				lines.push(`${head} The user was idle, so step${remaining.length > 1 ? `s ${failedAt + 1}-${steps.length} were` : ` ${failedAt + 1} was`} sent once more in the foreground (the driver fronts the window, acts, then restores the app that was in front). Result of that second run:`);
				return { ...again, content: [{ type: "text", text: [...lines, text?.type === "text" ? text.text : ""].join("\n") }], details: { ...again.details, escalated: { to: "foreground", from_step: failedAt + 1, changed: !again.isError } } };
			}
		}
	}
	const body = out.content.find((part) => part.type === "text");
	out.content = [{ type: "text", text: [...lines, ...(body?.type === "text" ? [body.text.replace(/^\n/, "")] : [])].join("\n") }];
	out.isError = !!failed;
	return out;
}

const sendKey = /^(?:return|enter|kp_enter|keypad_enter)$/i;

function isSend(steps: Step[], stepArgs: Args[], i: number): boolean {
	const { tool } = steps[i];
	const args = stepArgs[i];
	if (tool === "press_key") return typeof args.key === "string" && sendKey.test(args.key) && !(Array.isArray(args.modifiers) && args.modifiers.some((m) => /^(?:shift|option|alt)$/i.test(String(m))));
	if (tool === "hotkey") return Array.isArray(args.keys) && args.keys.some((k) => sendKey.test(String(k))) && !args.keys.some((k) => /^(?:shift|option|alt)$/i.test(String(k)));
	return tool === "click" && typeof args.name === "string" && sendButton.test(args.name.trim());
}

const targetKeys = ["role", "name", "nth"];
const vague = [...sensitiveTerms, "send now", "send message", "post", "reply", "sign", "login"];
const acted = /\bon \[\d+\] (AX\w+) "([^"]*)"/;

function named(args: Args): boolean {
	return targetKeys.some((key) => args[key] !== undefined);
}

function sensitiveName(role: string, name: string): boolean {
	const needle = name.trim().toLowerCase();
	return /secure/i.test(role) || blockedTarget({ role, title: name }) || sendButton.test(name.trim()) || vague.some((term) => term.includes(needle));
}

function planBlock(steps: Step[]): { step: number; message: string } | undefined {
	let first: number | undefined;
	for (const [i, step] of steps.entries()) {
		const args = step.args ?? {};
		const at = `Step ${i + 1} (${step.tool})`;
		if (args.app !== undefined || args.window !== undefined) return { step: i + 1, message: `${at}: steps act in the call's pid and window_id; app and window are not accepted.` };
		if (named(args)) {
			if (args.element_index !== undefined) return { step: i + 1, message: `${at}: give element_index or role and name, not both.` };
			if (typeof args.role !== "string" || typeof args.name !== "string" || !args.name.trim()) return { step: i + 1, message: `${at}: a step addressed by name needs both role and name.` };
			if (sensitiveName(args.role, args.name)) return { step: i + 1, message: `Blocked: ${at} names "${args.name}", which can match a send, sign-in, delete or other sensitive control. Never address those by name: stop the plan before it, read, and act on them by element_index.` };
		} else if (args.element_index !== undefined && first !== undefined) {
			return { step: i + 1, message: `${at}: its element_index is from the screen before step ${first + 1}, which may change it. Address it by role and name.` };
		}
		if (first === undefined && (named(args) || step.wait_for !== undefined)) first = i;
	}
}

function notSent(step: (Args & { ok?: boolean }) | undefined): boolean {
	return step?.ok !== true && (step?.phase === "find" || step?.phase === "wait_for");
}

function observedIndex(pid: number, windowId: number, args: Args): number | undefined {
	const snap = snapshotOf(pid, windowId);
	if (!snap || typeof args.role !== "string" || typeof args.name !== "string") return;
	const role = args.role.toLowerCase().replace(/^ax/, "").replace(/[\s_-]/g, "");
	const name = args.name.trim().toLowerCase();
	const labels = (index: number) => [snap.selectors.get(index)?.title, snap.selectors.get(index)?.label].map((label) => label?.toLowerCase());
	const roleMatch = [...snap.selectors].filter(([, selector]) => selector.role.toLowerCase().replace(/^ax/, "") === role).map(([index]) => index);
	const exact = roleMatch.filter((index) => labels(index).includes(name));
	const partial = roleMatch.filter((index) => labels(index).some((label) => label?.includes(name)));
	const hits = exact.length ? exact : partial;
	return hits.length === 1 ? hits[0] : undefined;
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
