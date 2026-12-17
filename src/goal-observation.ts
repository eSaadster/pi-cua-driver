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

// Wait only after a fused successor was unchanged. An ordinary action already
// gets the driver's default wait and must not pay a second one here.
export async function settleGoalObservation(read: () => Promise<void>, changed: () => boolean, signal: AbortSignal): Promise<void> {
	for (const delay of [40, 80, 120, 160, 200]) {
		await sleep(delay, undefined, { signal });
		await read();
		if (changed()) return;
	}
}
