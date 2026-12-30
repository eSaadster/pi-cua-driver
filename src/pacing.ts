import type { CuaResult } from "./client.js";
import { onClear } from "./windows.js";

type Args = Record<string, unknown>;
interface WireStep {
	tool?: unknown;
	args?: unknown;
	wait_for?: unknown;
	timeout_ms?: unknown;
	expect?: unknown;
}

const refusal = /\bunknown arguments? [^;\n]*\bpost_action_wait\b/;
let supported = true;

onClear(() => {
	supported = true;
});

export function skipWait(args: Args): Args {
	return !supported || args.post_action_wait !== undefined ? args : { ...args, post_action_wait: "none" };
}

function conditioned(steps: WireStep[], i: number): boolean {
	const step = steps[i];
	const next = steps[i + 1];
	if (step.tool === "set_value" || (Array.isArray(step.expect) && step.expect.length > 0) || next?.wait_for !== undefined) return true;
	// Native named actions already wait for their target. Don't stack a
	// window-discovery hold in front of that wait on the same window.
	if (step.tool !== "click" || !next || next.timeout_ms === 0) return false;
	const from = step.args as Args | undefined;
	const to = next.args as Args | undefined;
	return !!from && !!to && typeof from.pid === "number" && typeof from.window_id === "number" &&
		from.pid === to.pid && from.window_id === to.window_id && to.nth === undefined &&
		typeof to.role === "string" && !!to.role.trim() && typeof to.name === "string" && !!to.name.trim();
}

export function skipStepWaits<T extends WireStep>(steps: T[]): T[] {
	let changed = false;
	const out = steps.map((step, i) => {
		if (!conditioned(steps, i)) return step;
		const args = (step.args ?? {}) as Args;
		const quiet = skipWait(args);
		if (quiet === args) return step;
		changed = true;
		return { ...step, args: quiet };
	});
	return changed ? out : steps;
}

function textOf(result: CuaResult): string {
	return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
}

export function waitRefused(result: CuaResult): boolean {
	const steps = Array.isArray(result.details.steps) ? result.details.steps as Array<{ ok?: boolean; message?: unknown } | undefined> : [];
	const messages = [result.isError ? textOf(result) : "", ...steps.map((step) => typeof step?.message === "string" ? step.message : "")];
	if (!messages.some((message) => refusal.test(message))) return false;
	supported = false;
	return !steps.some((step) => step?.ok === true);
}

export async function callQuiet(args: Args, send: (args: Args) => Promise<CuaResult>): Promise<CuaResult> {
	const quiet = skipWait(args);
	const result = await send(quiet);
	return quiet !== args && waitRefused(result) ? send(args) : result;
}

export async function runStepsQuiet<T extends WireStep>(steps: T[], send: (steps: T[]) => Promise<CuaResult>): Promise<CuaResult> {
	const quiet = skipStepWaits(steps);
	const result = await send(quiet);
	return quiet !== steps && waitRefused(result) ? send(steps) : result;
}
