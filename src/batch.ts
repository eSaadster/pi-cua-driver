import { setTimeout as sleep } from "node:timers/promises";
import { callTool, type CuaResult } from "./client.js";
import { getWindowAX, isUnverified } from "./windows.js";
import { attachTimings, withTimings } from "./metrics.js";
import { stepLabel, type Progress } from "./progress.js";

interface Batch {
	pid?: number;
	window_id?: number;
	actions: Array<{ tool: string; args: Record<string, unknown> }>;
	delay_ms?: number;
}

type Invoke = (tool: string, args: Record<string, unknown>) => Promise<CuaResult>;
type Validate = (tool: string, args: Record<string, unknown>) => void;

/** An action error. `dispatched: false` means the driver never received the input. */
export class ActionError extends Error {
	constructor(message: string, readonly dispatched: boolean, readonly code?: string) {
		super(message);
	}
}

export function checkResult(result: CuaResult): void {
	if (result.isError || result.details.success === false || result.details.ok === false) {
		const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");
		throw new ActionError(String(result.details.error ?? (text || "Driver action failed")), result.details.dispatched !== false,
			typeof result.details.code === "string" ? result.details.code : undefined);
	}
}

async function recoveryTree(pid: unknown, windowId: unknown, signal?: AbortSignal): Promise<CuaResult> {
	if (typeof pid !== "number") throw new Error("No target pid");
	if (typeof windowId !== "number") {
		// A keyboard-only batch may have no window ID. Prefer the frontmost window of this pid.
		const result = await callTool("list_windows", { pid }, { signal });
		checkResult(result);
		const windows = result.details.windows as Array<{ window_id: number; z_index: number }>;
		windowId = windows?.sort((a, b) => b.z_index - a.z_index)[0]?.window_id;
	}
	if (typeof windowId !== "number") throw new Error(`No window for pid ${pid}`);
	const snapshot = await getWindowAX(pid, windowId, signal, undefined, "recovery");
	checkResult(snapshot);
	return snapshot;
}

function resolve(batch: Batch, args: Record<string, unknown>) {
	const pid = args.pid ?? batch.pid;
	const windowId = args.window_id ?? (batch.pid === undefined || pid === batch.pid ? batch.window_id : undefined);
	return { pid, windowId };
}

function input(batch: Batch, tool: string, args: Record<string, unknown>) {
	const { pid, windowId } = resolve(batch, args);
	const value: Record<string, unknown> = { ...args, pid };
	// A window-only press_key takes a different focus path. Do not implicitly opt into it.
	if (windowId !== undefined && (args.element_index !== undefined || tool.endsWith("click") || tool === "cua_scroll")) {
		value.window_id = windowId;
	}
	return value;
}

export async function runBatch(batch: Batch, invoke: Invoke, signal?: AbortSignal, validate?: Validate, progress?: Progress): Promise<CuaResult> {
	const { value, timings } = await withTimings(() => runBatchInner(batch, invoke, signal, validate, progress));
	return attachTimings(value, timings);
}

async function runBatchInner(batch: Batch, invoke: Invoke, signal?: AbortSignal, validate?: Validate, progress?: Progress): Promise<CuaResult> {
	const { actions, delay_ms = 0 } = batch;
	// Validate every step before the first input, so a bad step 3 cannot leave steps 1-2 applied.
	if (validate) {
		for (const [index, { tool, args }] of actions.entries()) {
			try {
				validate(tool, input(batch, tool, args));
			} catch (err) {
				const error = err instanceof Error ? err.message : String(err);
				const details = { completed: 0, failed_step: index + 1, tool, error, dispatched: false };
				return { content: [{ type: "text", text: `Step ${index + 1} (${tool}) is invalid: ${error}\nNo action ran.` }], details, isError: true };
			}
		}
	}
	const windows = new Map<number, number>();
	const warnings: string[] = [];
	for (const [index, { tool, args }] of actions.entries()) {
		signal?.throwIfAborted();
		if (index && delay_ms) await sleep(delay_ms, undefined, { signal });
		const { pid, windowId } = resolve(batch, args);
		if (typeof pid === "number" && typeof windowId === "number") windows.set(pid, windowId);
		progress?.(`step ${index + 1}/${actions.length}: ${stepLabel(tool, args, pid, windowId)}`);

		let error: string | undefined;
		let dispatched = true;
		let unverified = false;
		try {
			const result = await invoke(tool, input(batch, tool, args));
			checkResult(result);
			if (isUnverified(result.details)) {
				const note = `Step ${index + 1} (${tool}) was sent but not verified.`;
				if (index < actions.length - 1) {
					unverified = true;
					error = `${note} Stopped before step ${index + 2}: read the window and confirm the effect before continuing. Do not repeat step ${index + 1} blindly.`;
				} else warnings.push(`${note} Read the window to confirm it.`);
			}
		} catch (err) {
			signal?.throwIfAborted();
			error = err instanceof Error ? err.message : String(err);
			dispatched = !(err instanceof ActionError && !err.dispatched);
		}
		if (error === undefined) continue;
		const completed = unverified ? index + 1 : index;
		const details: Record<string, unknown> = { completed, failed_step: unverified ? undefined : index + 1, tool, error, dispatched };
		if (unverified) details.unverified_step = index + 1;
		// Nothing reached the driver yet: keep the live snapshot and its indices untouched.
		if (!dispatched && index === 0) {
			return { content: [{ type: "text", text: `Step 1 (${tool}) failed before dispatch: ${error}\nNo action ran.` }], details, isError: true };
		}
		let context: string;
		progress?.(`step ${index + 1}/${actions.length} ${unverified ? "unverified" : "failed"}: reading window`);
		try {
			const snapshot = await recoveryTree(pid, typeof pid === "number" ? windows.get(pid) : undefined, signal);
			details.tree_markdown = snapshot.details.tree_markdown;
			details.snapshot_id = snapshot.details.snapshot_id;
			details.ax_role = "recovery";
			context = `Recovery read (indices below are now live):\n${snapshot.content.find((part) => part.type === "text")?.text ?? "(empty)"}`;
		} catch (snapshotError) {
			signal?.throwIfAborted();
			context = `AX tree unavailable: ${snapshotError instanceof Error ? snapshotError.message : snapshotError}`;
			details.snapshot_error = context;
		}
		const head = unverified ? error : `Step ${index + 1} (${tool}) failed: ${error}`;
		return { content: [{ type: "text", text: `${head}\n${context}` }], details, isError: true };
	}
	const text = [`Completed ${actions.length} actions.`, ...warnings].join("\n");
	return { content: [{ type: "text", text }], details: { completed: actions.length, ...(warnings.length && { unverified: warnings }) } };
}
