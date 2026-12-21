import type { AXNode } from "./ax.js";

export type PageState = "ready" | "loading" | "elsewhere" | "none";

function hostOf(text: string): string | undefined {
	const match = /^(?:https?:\/\/)?(?:[^/@\s]*@)?((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+|localhost)(?::\d+)?(?:[/?#]|$)/iu.exec(text.trim());
	return match?.[1].toLowerCase().replace(/^www\./, "");
}

export function pageHosts(urls: unknown): string[] {
	if (!Array.isArray(urls)) return [];
	return urls.flatMap((url) => typeof url === "string" && /^https?:\/\//i.test(url) ? hostOf(url) ?? [] : []);
}

export function pageState(nodes: AXNode[], hosts: string[]): PageState {
	const at = nodes.findIndex((node) => node.role === "AXWebArea");
	if (at < 0) return "none";
	let end = at + 1;
	while (end < nodes.length && nodes[end].depth > nodes[at].depth) end++;
	if (!nodes.slice(at + 1, end).some((node) => node.title || node.label || node.value?.trim())) return "loading";
	const shown = [...nodes.slice(0, at), ...nodes.slice(end)]
		.filter((node) => node.role === "AXTextField" || node.role === "AXComboBox")
		.flatMap((node) => hostOf(node.value ?? "") ?? []);
	return !shown.length || shown.some((host) => hosts.some((want) => host === want || host.endsWith(`.${want}`))) ? "ready" : "elsewhere";
}
