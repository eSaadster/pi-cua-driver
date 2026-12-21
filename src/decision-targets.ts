import { isDisabled, type AXNode, type Selector } from "./ax.js";

export const navigationRoles = ["AXButton", "AXLink", "AXTab", "AXRadioButton", "AXPopUpButton", "AXDisclosureTriangle", "AXMenuItem"] as const;
export const fieldRoles = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"] as const;

export const sensitiveTerms = ["password", "passcode", "secret", "token", "credential", "otp", "2fa", "sign in", "log in", "authenticate", "authorize", "grant", "allow", "permit", "install", "download", "export", "delete", "remove", "erase", "reset", "wipe", "trash", "send", "publish", "submit", "pay", "purchase", "buy", "checkout", "transfer", "confirm", "accept", "approve", "share", "upload", "deploy", "merge", "revoke", "disable"];
export const sensitive = new RegExp(`\\b(?:${sensitiveTerms.map((term) => term.replace(" ", "[ -]?")).join("|")})\\b`, "i");

function words(text: string): string {
	return text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
}

export function blockedTarget(target: Selector): boolean {
	return target.role === "AXSecureTextField" || sensitive.test(words([target.title, target.label, target.identifier].join(" ")));
}

export function actionable(node: AXNode): boolean {
	return node.index !== undefined && !!(node.title || node.label || node.identifier) && !isDisabled(node);
}

export function labelOf(node: Selector): string {
	return JSON.stringify({ role: node.role, title: node.title?.slice(0, 100), label: node.label?.slice(0, 100), identifier: node.identifier?.slice(0, 100) });
}

export function matchesSelector(node: AXNode, selector: Selector): boolean {
	return node.role === selector.role && (!selector.title || node.title === selector.title) &&
		(!selector.label || node.label === selector.label) && (!selector.identifier || node.identifier === selector.identifier);
}

export function selectorOf(node: AXNode): Selector {
	const { role, title, label, identifier } = node;
	return { role, title, label, identifier };
}

export function supportedFor(tool: string, role: string): boolean {
	if (tool === "cua_click") return navigationRoles.some((candidate) => candidate === role);
	if (tool === "cua_set_value" || tool === "cua_type_text") return fieldRoles.some((candidate) => candidate === role);
	return false;
}

export function shortlist(nodes: AXNode[], recorded: Selector, max: number): AXNode[] {
	const candidates = nodes.filter((node) => node.role === recorded.role && actionable(node) && !blockedTarget(node));
	const key = (node: Selector) => [node.role, node.title, node.label, node.identifier].join("\0");
	const counts = new Map<string, number>();
	for (const node of nodes) {
		if (node.role !== recorded.role || node.index === undefined) continue;
		counts.set(key(node), (counts.get(key(node)) ?? 0) + 1);
	}
	const tokens = (value: Selector) => new Set(words([value.title, value.label, value.identifier].join(" ")).toLowerCase().match(/[\p{L}\p{N}]+/gu));
	const source = tokens(recorded);
	const ranked = candidates.filter((node) => counts.get(key(node)) === 1).map((node) => ({
		node,
		score: (recorded.identifier && recorded.identifier === node.identifier ? 5 : 0) +
			[...tokens(node)].filter((part) => source.has(part)).length,
	}));
	// For large trees, do not send an arbitrary slice if lexical narrowing found nothing.
	if (ranked.length > max) {
		const relevant = ranked.filter(({ score }) => score > 0);
		if (relevant.length > max || !relevant.length) return [];
		return relevant.sort((a, b) => b.score - a.score).map(({ node }) => node);
	}
	return ranked.sort((a, b) => b.score - a.score).map(({ node }) => node);
}
