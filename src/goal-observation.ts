import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { AXNode } from "./ax.js";
import { recordTiming } from "./metrics.js";

export interface GoalObservation {
	tool: "click" | "set_value";
	pid: number;
	window_id: number;
	element_index: number;
	value?: string;
	token?: string;
	requireComplete?: boolean;
	expect?: { role: string; name: string; timeout_ms: number };
	expectMissed?: boolean;
	dispatched?: boolean;
	snapshotId?: string;
	nodes?: AXNode[];
}

export const goalObservation = new AsyncLocalStorage<GoalObservation>();

export function structuralSignature(nodes: AXNode[]): string {
	return JSON.stringify(nodes.map(({ role, title, label, identifier, value, state }) =>
		[role, title, label, identifier, value, state.split(" ").filter((part) => !/^focused(?:=|$)/.test(part)).join(" ")]));
}

// A fused successor can be an intermediate loading tree. An ordinary action
// already gets the driver's default wait and does not settle here.
//
// Measure from the fused reply, not the end of each AX walk. Skip missed
// deadlines rather than stacking sleeps on top of slow reads. Keep the same
// 550 ms budget but cap the gap between checks at 120 ms.
const SETTLE_AT_MS = [10, 30, 70, 130, 210, 310, 430, 550];

export async function settleGoalObservation(read: (since?: boolean) => Promise<void>, ready: () => boolean, signal: AbortSignal): Promise<void> {
	const started = performance.now();
	try {
		for (const offset of SETTLE_AT_MS) {
			const delay = started + offset - performance.now();
			if (delay <= 0) continue;
			if (delay > 0) await sleep(delay, undefined, { signal });
			signal.throwIfAborted();
			await read(true);
			if (ready()) return;
		}
	} finally {
		recordTiming("settle", performance.now() - started);
	}
}
