import type { ContextEvent } from "@mariozechner/pi-coding-agent";

const snapshots = new Set(["cua_launch_app", "cua_get_accessibility_tree", "cua_get_window_state", "cua_batch", "cua_execute_goal", "cua_run_steps"]);
const actions = new Set(["cua_click", "cua_right_click", "cua_double_click", "cua_type_text", "cua_type_text_chars", "cua_set_value", "cua_press_key", "cua_hotkey", "cua_scroll", "cua_invoke_menu", "cua_run_script"]);
const evidenceMarker = "[Evidence only:";

type Message = ContextEvent["messages"][number];

function detailsOf(message: Message): Record<string, unknown> {
	const data = "structuredContent" in message ? message.structuredContent : undefined;
	return { ...(typeof data === "object" && data ? data : {}), ...("details" in message && typeof message.details === "object" ? message.details : {}) };
}

/**
 * Only change the model input. Session history and the driver's AX cache stay intact.
 * The newest AX tree stays whole. When it is a recovery read after a failed batch,
 * the newest earlier read also stays visible as evidence, labelled as superseded.
 * Every other tree becomes a summary that names its snapshot.
 */
export function compactContext({ messages }: ContextEvent) {
	let live: Record<string, unknown> | undefined;
	let keptEvidence = false;
	let copy: typeof messages | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "toolResult" || !(snapshots.has(message.toolName) || actions.has(message.toolName))) continue;
		const details = detailsOf(message);
		const hasTree = typeof details.tree_markdown === "string" || !actions.has(message.toolName) && message.content.some((block) =>
			block.type === "text" && /(?:"tree_markdown"\s*:|Current AX tree:|Recovery read|\[\d+\] AX\w+|^window_id=\d+ pid=\d+ elements=\d+\b)/.test(block.text));
		if (!hasTree) continue;
		if (!live) {
			live = details;
			continue;
		}
		const { pid, window_id, bundle_id, completed, failed_step, tool, error, snapshot_id, query, ax_role, action_summary } = details;
		const liveId = typeof live.snapshot_id === "string" ? live.snapshot_id : "the newest read";
		if (!keptEvidence && live.ax_role === "recovery" && details.ax_role !== "recovery") {
			keptEvidence = true;
			const first = message.content[0];
			if (first?.type === "text" && first.text.startsWith(evidenceMarker)) continue;
			const note = `${evidenceMarker} snapshot ${snapshot_id ?? "(unnamed)"} was superseded by ${liveId} after a failed step. Its indices are not live; re-read before acting on them.]`;
			copy ??= messages.slice();
			copy[i] = { ...message, content: [{ type: "text", text: note }, ...message.content] };
			continue;
		}
		const ax = `Superseded snapshot${typeof snapshot_id === "string" ? ` ${snapshot_id}` : ""}: its indices are not live. Re-read before acting.`;
		const summary = { pid, window_id, bundle_id, completed, failed_step, tool, error, snapshot_id, query, ax_role, action_summary, ax };
		copy ??= messages.slice();
		copy[i] = {
			...message,
			content: [{ type: "text", text: JSON.stringify(summary) }],
			details: summary,
			...("structuredContent" in message && message.structuredContent !== undefined && { structuredContent: summary }),
		};
	}
	if (copy) return { messages: copy };
}
