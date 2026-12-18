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
	dispatched?: boolean;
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
// Polls start almost immediately and double up to a short cap, so a control
// that appears 20 ms after the action is seen at ~30 ms instead of waiting for
// a fixed 25/50/80 schedule to drain. Each follow-up asks for "since: latest"
// so the driver returns a diff (when it supports diffs) instead of the full
// tree. The schedule deliberately stays bounded: a window that never becomes
// ready costs at most six cheap reads and then stops.
const SETTLE_DELAYS_MS = [10, 20, 40, 80, 160, 240];

export async function settleGoalObservation(read: (since?: boolean) => Promise<void>, ready: () => boolean, signal: AbortSignal): Promise<void> {
	const started = performance.now();
	try {
		for (const delay of SETTLE_DELAYS_MS) {
			await sleep(delay, undefined, { signal });
			await read(true);
			if (ready()) return;
		}
	} finally {
		recordTiming("settle", performance.now() - started);
	}
}
