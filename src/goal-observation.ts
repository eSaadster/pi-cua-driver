import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { AXNode } from "./ax.js";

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
export async function settleGoalObservation(read: () => Promise<void>, ready: () => boolean, signal: AbortSignal): Promise<void> {
	for (const delay of [25, 50, 80, 120, 160, 200]) {
		await sleep(delay, undefined, { signal });
		await read();
		if (ready()) return;
	}
}
