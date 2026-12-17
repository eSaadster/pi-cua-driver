import { setTimeout as sleep } from "node:timers/promises";
import { callTool, type CuaResult } from "./client.js";
import { getWindowAX } from "./windows.js";

interface Batch {
	pid?: number;
	window_id?: number;
	actions: Array<{ tool: string; args: Record<string, unknown> }>;
	delay_ms?: number;
}

type Invoke = (tool: string, args: Record<string, unknown>) => Promise<CuaResult>;

export function checkResult(result: CuaResult): void {
	if (result.isError || result.details.success === false || result.details.ok === false) {
		const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");
		throw new Error(String(result.details.error ?? (text || "Driver action failed")));
	}
}

async function recoveryTree(pid: unknown, windowId: unknown, signal?: AbortSignal): Promise<string> {
	if (typeof pid !== "number") throw new Error("No target pid");
	if (typeof windowId !== "number") {
		// A keyboard-only batch may have no window ID. Prefer the frontmost window of this pid.
		const result = await callTool("list_windows", { pid }, { signal });
		checkResult(result);
		const windows = result.details.windows as Array<{ window_id: number; z_index: number }>;
		windowId = windows?.sort((a, b) => b.z_index - a.z_index)[0]?.window_id;
	}
	if (typeof windowId !== "number") throw new Error(`No window for pid ${pid}`);
	const snapshot = await getWindowAX(pid, windowId, signal);
	checkResult(snapshot);
	return String(snapshot.details.tree_markdown ?? snapshot.content.find((block) => block.type === "text")?.text ?? "");
}

export async function runBatch(batch: Batch, invoke: Invoke, signal?: AbortSignal): Promise<CuaResult> {
	const { actions, delay_ms = 0 } = batch;
	const windows = new Map<number, number>();
	for (const [index, { tool, args }] of actions.entries()) {
		signal?.throwIfAborted();
		if (index && delay_ms) await sleep(delay_ms, undefined, { signal });
		const pid = args.pid ?? batch.pid;
		const windowId = args.window_id ?? (batch.pid === undefined || pid === batch.pid ? batch.window_id : undefined);
		const input: Record<string, unknown> = { ...args, pid };
		// A window-only press_key takes a different focus path. Do not implicitly opt into it.
		if (windowId !== undefined && (args.element_index !== undefined || tool.endsWith("click") || tool === "cua_scroll")) {
			input.window_id = windowId;
		}
		if (typeof pid === "number" && typeof windowId === "number") windows.set(pid, windowId);

		try {
			checkResult(await invoke(tool, input));
		} catch (err) {
			signal?.throwIfAborted();
			const error = err instanceof Error ? err.message : String(err);
			const details: Record<string, unknown> = { completed: index, failed_step: index + 1, tool, error };
			let context: string;
			try {
				const tree = await recoveryTree(pid, typeof pid === "number" ? windows.get(pid) : undefined, signal);
				details.tree_markdown = tree;
				context = `Current AX tree:\n${tree || "(empty)"}`;
			} catch (snapshotError) {
				signal?.throwIfAborted();
				context = `AX tree unavailable: ${snapshotError instanceof Error ? snapshotError.message : snapshotError}`;
				details.snapshot_error = context;
			}
			return {
				content: [{ type: "text", text: `Step ${index + 1} (${tool}) failed: ${error}\n${context}` }],
				details,
				isError: true,
			};
		}
	}
	return {
		content: [{ type: "text", text: `Completed ${actions.length} actions.` }],
		details: { completed: actions.length },
	};
}
