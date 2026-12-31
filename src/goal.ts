import { compactAX, isDisabled, type AXNode, type Selector } from "./ax.js";
import { ActionError, checkResult } from "./batch.js";
import type { CuaResult } from "./client.js";
import { actionable, blockedTarget, labelOf, matchesSelector, supportedFor } from "./decision-targets.js";
import { pickDecision } from "./decision.js";
import { goalObservation, settleGoalObservation, structuralSignature, type GoalObservation } from "./goal-observation.js";
import { attachTimings, timed, timedSync, withTimings } from "./metrics.js";
import { pickLocal } from "./prefilter.js";
import { controlLabel, type Progress } from "./progress.js";
import { scanWindow, snapshotToken, wideElements } from "./windows.js";

type Anchor = Selector & { value?: string };
type GoalSelector = Selector & { parent?: Selector & { contains: Anchor } };
type Action = { target: GoalSelector } & ({ action: "press" } | { action: "set_value"; value: string });
interface Goal {
	pid: number;
	window_id: number;
	goal: string;
	allow: Action[];
	done: { target: GoalSelector; value?: string };
	max_steps?: number;
	ordered?: boolean;
	success_observation?: "tree" | "receipt";
}

export type DecisionSource = "deterministic" | "jev" | "abstain";

type Invoke = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<CuaResult>;

function named(selector: Selector): boolean {
	return !!(selector.title?.trim() || selector.label?.trim() || selector.identifier?.trim());
}

function visible(nodes: AXNode[], selector: GoalSelector): AXNode | undefined {
	const { parent } = selector;
	if (!parent) {
		const matches = nodes.filter((node) => matchesSelector(node, selector));
		return matches.length === 1 ? matches[0] : undefined;
	}
	const { contains } = parent;
	let matchedParent = false;
	let target: AXNode | undefined;
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		if (!matchesSelector(node, parent)) continue;
		let anchors = 0;
		let safeAnchor = false;
		let count = 0;
		let found: AXNode | undefined;
		for (let j = i + 1; j < nodes.length && nodes[j].depth > node.depth; j++) {
			const child = nodes[j];
			if (child.role === parent.role) {
				while (j + 1 < nodes.length && nodes[j + 1].depth > child.depth) j++;
				continue;
			}
			if (matchesSelector(child, contains) && (contains.value === undefined || child.value === contains.value)) {
				anchors++;
				safeAnchor = !blockedTarget(child);
			}
			if (matchesSelector(child, selector)) {
				count++;
				found = child;
			}
		}
		if (!anchors) continue;
		if (matchedParent || anchors !== 1 || !safeAnchor || blockedTarget(node)) return;
		matchedParent = true;
		if (count === 1) target = found;
	}
	return target;
}

// A driver check is only a wake-up hint. Native name matching can be
// broader than our exact selectors; the returned tree is still authoritative.
function readinessHint(goal: Goal, index: number, nodes: AXNode[], used: ReadonlySet<number>): GoalObservation["expect"] {
	if (!goal.ordered && goal.allow.some((_, i) => i !== index && !used.has(i))) return;
	const next = goal.ordered ? goal.allow[index + 1] : undefined;
	if (!next && goal.done.value !== undefined) return;
	const target = next?.target ?? goal.done.target;
	const { role, title, label, identifier, parent } = target;
	if (parent || identifier || label || !title?.trim() || !/^AX(Button|Link|Heading|StaticText)$/.test(role)) return;
	if (nodes.some((node) => matchesSelector(node, target))) return;
	return { role: role.slice(2).toLowerCase(), name: title, timeout_ms: 550 };
}

function canAct(node: AXNode, target: GoalSelector): boolean {
	if (target.parent && node.role === "AXDisclosureTriangle") {
		return node.index !== undefined && node.pressable === true && !isDisabled(node) && !blockedTarget(node);
	}
	return actionable(node) && !blockedTarget(node);
}

function receiptSelector({ role, title, label, identifier }: Selector): Selector {
	return { role, ...(title !== undefined && { title }), ...(label !== undefined && { label }), ...(identifier !== undefined && { identifier }) };
}

function doneReceipt({ target, value }: Goal["done"]) {
	const { parent } = target;
	return {
		target: {
			...receiptSelector(target),
			...(parent && { parent: {
				...receiptSelector(parent),
				contains: { ...receiptSelector(parent.contains), ...(parent.contains.value !== undefined && { value_matched: true }) },
			} }),
		},
		...(value !== undefined && { value_matched: true }),
	};
}

export async function executeGoal(goal: Goal, invoke: Invoke, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => executeGoalInner(goal, invoke, signal, progress));
	return attachTimings(value, timings);
}

async function executeGoalInner(goal: Goal, invoke: Invoke, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const relative = [...goal.allow.map(({ target }) => target.parent), goal.done.target.parent].filter((parent) => parent !== undefined);
	if (relative.length && !goal.ordered) throw new Error("Parent-relative goal selectors require ordered:true.");
	if (relative.some((parent) => blockedTarget(parent) || blockedTarget(parent.contains) ||
		!named(parent.contains) && !parent.contains.value?.trim())) {
		throw new Error("Each parent needs a non-sensitive descendant selector with an exact name, identifier or value.");
	}
	if (!goal.done.target.role || goal.allow.some(({ target }) => !named(target) && !(target.parent && target.role === "AXDisclosureTriangle"))) {
		throw new Error("Each action needs a named target or a parent-relative disclosure triangle.");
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
	let observedSnapshot: string | undefined;
	let attempted = false;
	const decisions: Array<{ step: number; source: DecisionSource; action?: number }> = [];

	async function read(since?: boolean, fresh = false, complete = relative.length > 0) {
		const snap = await scanWindow(pid, window_id, runSignal, {
			...(complete ? { max_elements: wideElements } : since ? { since: "latest" } : {}),
			...(fresh && { fresh: true }),
		});
		checkResult(snap.result);
		const details = snap.result.details;
		if (complete && (snap.diff !== undefined || details.truncated === true || typeof details.tree_markdown !== "string" ||
			details.pid !== pid || details.window_id !== window_id || typeof details.snapshot_id !== "string")) {
			throw new Error(relative.length ? "Parent-relative goals require a complete AX snapshot of the goal window."
				: "Safe goal revalidation requires a complete AX snapshot of the goal window.");
		}
		observedSnapshot = typeof details.snapshot_id === "string" ? details.snapshot_id : undefined;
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
			return node && canAct(node, action.target) ? [{ id: `a${i}`, label: `${action.action} ${labelOf(action.target)}` }] : [];
		});
	}

	function result(status: "done" | "stopped", reason?: string, evidence: { code?: "stale_before_dispatch"; dispatched?: boolean; tree_stale?: boolean } = {}): CuaResult {
		const summary = `${status === "done" ? "Goal verified" : `Goal stopped: ${reason}`} (${used.size} actions completed).`;
		const outcome = { pid, window_id, status, completed: used.size, error: reason, attempted_unverified: attempted, decisions, ...evidence };
		if (status === "done" && goal.success_observation === "receipt") {
			const receipt = doneReceipt(goal.done);
			const details = { ...outcome, receipt };
			return { content: [{ type: "text", text: `${summary} Verified ${JSON.stringify(receipt)}.` }], details, structuredContent: details, isError: false };
		}
		const tree_markdown = timedSync("compact", () => compactAX(nodes));
		const warning = attempted ? "\nThe last action may have run. Inspect the window before retrying."
			: evidence.tree_stale ? "\nThe AX tree below predates the refused action. Read the window again before retrying." : "";
		const label = evidence.tree_stale ? "Last observed AX tree (stale)" : "Current AX tree";
		const details = { ...outcome, tree_markdown };
		return {
			content: [{ type: "text", text: `${summary}${warning}\n${label}:\n${tree_markdown || "(no controls)"}` }],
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
			const tool = action.action === "press" ? "click" : "set_value";
			const value = action.action === "set_value" ? action.value : undefined;
			let dispatched: { observation: GoalObservation; before: string | undefined } | undefined;
			let rebound = false;
			for (;;) {
				const node = visible(nodes, action.target);
				if (!node || !canAct(node, action.target)) {
					return rebound
						? result("stopped", "the approved control changed during revalidation; the refused action was not sent", { code: "stale_before_dispatch", dispatched: false })
						: result("stopped", "chosen control changed before dispatch");
				}
				const element_index = node.index!;
				const args = { pid, window_id, element_index, ...(value !== undefined && { value }) };
				const token = snapshotToken(pid, window_id, element_index);
				if (relative.length && (!token || token !== `${observedSnapshot}:${element_index}`)) {
					return result("stopped", "AX snapshot changed before the parent-relative action");
				}
				const observation: GoalObservation = {
					tool, pid, window_id, element_index, value, token, requireComplete: relative.length > 0,
					expect: relative.length ? undefined : readinessHint(goal, i, nodes, used),
				};
				const before = token ? structuralSignature(nodes) : undefined;
				progress?.(`step ${step}: ${rebound ? "retry once after a fresh read, " : ""}${action.action === "press" ? "press" : "set"} ${controlLabel(action.target) ?? action.target.role}`);
				attempted = true;
				try {
					// invoke still runs Pi's nested policy. Only the actual child handler
					// can consume this scoped observation and dispatch the fused action.
					checkResult(await goalObservation.run(observation, () => invoke(`cua_${tool}`, args, runSignal)));
				} catch (error) {
					if (!(error instanceof ActionError && error.code === "stale_before_dispatch" && !error.dispatched) || observation.dispatched) throw error;
					// The child refused the snapshot token before any input was sent.
					attempted = false;
					if (rebound) return result("stopped", error.message, { code: error.code, dispatched: false, tree_stale: true });
					rebound = true;
					progress?.(`step ${step}: revalidating the approved control after a pre-dispatch snapshot change`);
					try {
						await read(undefined, true, true);
					} catch (readError) {
						return result("stopped", `${readError instanceof Error ? readError.message : String(readError)}; the refused action was not sent.`,
							{ code: error.code, dispatched: false, tree_stale: true });
					}
					if (finished()) break;
					continue;
				}
				dispatched = { observation, before };
				break;
			}
			if (!dispatched) continue;
			const { observation, before } = dispatched;
			if (observation.nodes) {
				nodes = observation.nodes;
				observedSnapshot = observation.snapshotId;
			} else {
				progress?.(`step ${step}: reading window`);
				await read();
			}
			if (observation.expectMissed && !finished()) return result("stopped", "expected control did not appear");
			attempted = false;
			used.add(i);
			const ready = () => finished() || (structuralSignature(nodes) !== before && (goal.ordered
				? availableOptions().some((option) => option.id === `a${i + 1}`)
				: availableOptions().length > 0));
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
