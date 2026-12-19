import { compactAX, type AXNode, type Selector } from "./ax.js";
import { checkResult } from "./batch.js";
import type { CuaResult } from "./client.js";
import { actionable, blockedTarget, labelOf, matchesSelector, supportedFor } from "./decision-targets.js";
import { pickDecision } from "./decision.js";
import { goalObservation, settleGoalObservation, structuralSignature, type GoalObservation } from "./goal-observation.js";
import { attachTimings, timed, timedSync, withTimings } from "./metrics.js";
import { pickLocal } from "./prefilter.js";
import { controlLabel, type Progress } from "./progress.js";
import { scanWindow, snapshotToken } from "./windows.js";

type Action = { target: Selector } & ({ action: "press" } | { action: "set_value"; value: string });
interface Goal {
	pid: number;
	window_id: number;
	goal: string;
	allow: Action[];
	done: { target: Selector; value?: string };
	max_steps?: number;
	ordered?: boolean;
}

export type DecisionSource = "deterministic" | "jev" | "abstain";

type Invoke = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<CuaResult>;

function named(selector: Selector): boolean {
	return !!(selector.title?.trim() || selector.label?.trim() || selector.identifier?.trim());
}

function visible(nodes: AXNode[], selector: Selector): AXNode | undefined {
	const matches = nodes.filter((node) => matchesSelector(node, selector));
	return matches.length === 1 ? matches[0] : undefined;
}

export async function executeGoal(goal: Goal, invoke: Invoke, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => executeGoalInner(goal, invoke, signal, progress));
	return attachTimings(value, timings);
}

async function executeGoalInner(goal: Goal, invoke: Invoke, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	// A role-only completion selector is valid when that role is unique in the window.
	if (!goal.done.target.role || goal.allow.some(({ target }) => !named(target))) {
		throw new Error("Each goal selector needs a role and a title, label or identifier.");
	}
	if (goal.allow.some(({ target, action }) => blockedTarget(target) ||
		!supportedFor(action === "press" ? "cua_click" : "cua_set_value", target.role))) {
		throw new Error("Only navigation controls and non-sensitive field writes are allowed in a goal.");
	}
	const timeout = AbortSignal.timeout(25_000);
	const runSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const { pid, window_id, max_steps = 5 } = goal;
	const used = new Set<number>();
	let nodes: AXNode[] = [];
	let attempted = false;
	const decisions: Array<{ step: number; source: DecisionSource; action?: number }> = [];

	async function read(since?: boolean) {
		const snap = await scanWindow(pid, window_id, runSignal, since ? { since: "latest" } : {});
		checkResult(snap.result);
		nodes = snap.nodes;
	}

	function finished() {
		const target = visible(nodes, goal.done.target);
		return !!target && (goal.done.value === undefined || target.value === goal.done.value);
	}

	function availableOptions() {
		return goal.allow.flatMap((action, i) => {
			if (used.has(i)) return [];
			const node = visible(nodes, action.target);
			return node && actionable(node) && !blockedTarget(node) ? [{ id: `a${i}`, label: `${action.action} ${labelOf(action.target)}` }] : [];
		});
	}

	function result(status: "done" | "stopped", reason?: string): CuaResult {
		const tree_markdown = timedSync("compact", () => compactAX(nodes));
		const summary = `${status === "done" ? "Goal verified" : `Goal stopped: ${reason}`} (${used.size} actions completed).`;
		const warning = attempted ? "\nThe last action may have run. Inspect the window before retrying." : "";
		const details = { pid, window_id, status, completed: used.size, error: reason, attempted_unverified: attempted, decisions, tree_markdown };
		return {
			content: [{ type: "text", text: `${summary}${warning}\nCurrent AX tree:\n${tree_markdown || "(no controls)"}` }],
			details, structuredContent: details, isError: status !== "done",
		};
	}

	try {
		progress?.("reading window");
		await read();
		while (!finished()) {
			if (used.size >= max_steps) return result("stopped", "step limit reached");
			const options = availableOptions();
			if (!options.length) return result("stopped", "no unique approved control is available");
			const step = decisions.length + 1;
			let choice: string | undefined;
			let source: DecisionSource;
			if (goal.ordered) {
				// Linear flow: only the next unused action in list order may run.
				const next = goal.allow.findIndex((_, i) => !used.has(i));
				choice = options.find(({ id }) => id === `a${next}`)?.id;
				source = "deterministic";
				if (!choice) {
					decisions.push({ step, source });
					return result("stopped", "the next approved control in order is not available");
				}
			} else if (options.length === 1) {
				// One visible approved control: nothing to decide, and the tree is already fresh.
				choice = options[0].id;
				source = "deterministic";
			} else {
				// A real branch. First try the local deterministic scorer: it only
				// answers when the goal fully names one approved label and no other
				// option is close. Ambiguity escalates to Zen unchanged.
				const local = pickLocal(goal.goal, options);
				if (local) {
					choice = local.choice;
					source = "deterministic";
				} else {
					// Approved selectors and a brief intent are enough. Do not send values, screenshots or raw AX data.
					progress?.(`step ${step}: asking Zen to choose`);
					const state = JSON.stringify({ goal: goal.goal, completed: [...used].map((i) => ({ action: goal.allow[i].action, target: labelOf(goal.allow[i].target) })) });
					choice = await timed("decision", () => pickDecision(state, "Which currently available, approved action advances the stated goal right now?", options, runSignal));
					source = choice ? "jev" : "abstain";
				}
			}
			decisions.push({ step, source, ...(choice && { action: Number(choice.slice(1)) }) });
			if (!choice) return result("stopped", "no confident next action");
			const i = Number(choice.slice(1));
			const action = goal.allow[i];
			// The window may have changed while the model decided. A local choice uses the read it was made from.
			if (source === "jev") {
				// A diff against the snapshot the decision saw: the driver still
				// re-reads the live tree, but only changed rows come back.
				progress?.(`step ${step}: re-reading window`);
				await read(true);
				if (finished()) break;
			}
			const node = visible(nodes, action.target);
			if (!node || !actionable(node) || blockedTarget(node)) return result("stopped", "chosen control changed before dispatch");
			const tool = action.action === "press" ? "click" : "set_value";
			const element_index = node.index!;
			const value = action.action === "set_value" ? action.value : undefined;
			const args = { pid, window_id, element_index, ...(value !== undefined && { value }) };
			const observation: GoalObservation = { tool, pid, window_id, element_index, value, token: snapshotToken(pid, window_id, element_index) };
			const before = observation.token ? structuralSignature(nodes) : undefined;
			progress?.(`step ${step}: ${action.action === "press" ? "press" : "set"} ${controlLabel(action.target) ?? action.target.role}`);
			attempted = true;
			// invoke still runs Pi's nested policy. Only the actual child handler
			// can consume this scoped observation and dispatch the fused action.
			checkResult(await goalObservation.run(observation, () => invoke(`cua_${tool}`, args, runSignal)));
			attempted = false;
			used.add(i);
			if (observation.nodes) nodes = observation.nodes;
			else {
				progress?.(`step ${step}: reading window`);
				await read();
			}
			const ready = () => finished() || (structuralSignature(nodes) !== before && availableOptions().length > 0);
			if (observation.dispatched && !ready()) {
				progress?.(`step ${step}: waiting for the window to settle`);
				await settleGoalObservation(read, ready, runSignal);
			}
		}
		return result("done");
	} catch (error) {
		return result("stopped", signal?.aborted ? "cancelled" : timeout.aborted ? "time limit reached" : error instanceof Error ? error.message : String(error));
	}
}
