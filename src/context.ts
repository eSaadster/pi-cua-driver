import type { ContextEvent } from "@mariozechner/pi-coding-agent";

const snapshots = new Set(["cua_launch_app", "cua_get_accessibility_tree", "cua_get_window_state", "cua_batch", "cua_execute_goal"]);

/** Only change the model input. Session history and the driver's AX cache stay intact. */
export function compactContext({ messages }: ContextEvent) {
	let latest = false;
	let copy: typeof messages | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "toolResult" || !snapshots.has(message.toolName)) continue;
		const data = "structuredContent" in message ? message.structuredContent : undefined;
		const details = { ...(typeof data === "object" ? data : {}), ...message.details };
		const hasTree = typeof details.tree_markdown === "string" || message.content.some((block) =>
			block.type === "text" && /(?:"tree_markdown"\s*:|Current AX tree:|\[\d+\] AX\w+|^window_id=\d+ pid=\d+ elements=\d+\b)/.test(block.text));
		if (!hasTree) continue;
		if (!latest) {
			latest = true;
			continue;
		}
		const { pid, window_id, bundle_id, completed, failed_step, tool, error } = details;
		const summary = { pid, window_id, bundle_id, completed, failed_step, tool, error, ax: "Superseded snapshot" };
		copy ??= messages.slice();
		copy[i] = {
			...message,
			content: [{ type: "text", text: JSON.stringify(summary) }],
			details: summary,
			...(data !== undefined && { structuredContent: summary }),
		};
	}
	if (copy) return { messages: copy };
}
