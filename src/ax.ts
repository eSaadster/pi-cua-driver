import type { CuaResult } from "./client.js";

export interface Selector {
	role: string;
	title?: string;
	label?: string;
	identifier?: string;
}

export interface AXNode extends Selector {
	index?: number;
	depth: number;
	value?: string;
	placeholder?: string;
	state: string;
}

// cua-driver 0.5.x: - [42] AXButton "Save" (Save file) [id=save actions=[press]]
// cua-driver 0.76: - [46] AXTextField (Channel or user name) [placeholder="Find…" enabled=false actions=[press]]
// Parse the entire snapshot. The presentation limits below must never hide a
// duplicate from the selector resolver or change the driver's index numbers.
export function parseAX(tree: string): AXNode[] {
	const nodes: AXNode[] = [];
	for (const line of tree.split("\n")) {
		const match = /^(\s*)(?:[-*] )?(?:\[(?:element_index )?(\d+)\]\s*)?(AX\w+)\b(.*)$/.exec(line);
		if (!match) continue;
		const [, indent, index, role, tail] = match;
		const title = /^\s*"((?:[^"\\]|\\.)*)"/.exec(tail);
		const rest = tail.slice(title?.[0].length ?? 0);
		const value = /(?:^|\s)=\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
		const label = /^\s*\((.*?)\)(?=\s*(?:=|\[|$))/.exec(rest)?.[1] ??
			(value?.index === 0 || /^\s*$/.test(rest.slice(0, value?.index ?? 0)) && value
				? /^\s*\((.*?)\)(?=\s*(?:\[|$))/.exec(rest.slice(value.index + value[0].length))?.[1] : undefined);
		// States and attributes live only in the trailing [...] block, never in a label or value.
		const block = /\[((?:[^[\]"]|"(?:[^"\\]|\\.)*"|\[[^\]]*\])*)\]\s*$/.exec(rest.slice(value ? value.index + value[0].length : 0));
		const metadata = block ? ` ${block[1]}` : "";
		const identifier = /(?:\[|\s)(?:id|identifier)=(?:"([^"]+)"|([^\s\]]+))/.exec(metadata);
		const placeholder = /(?:\[|\s)placeholder="((?:[^"\\]|\\.)*)"/.exec(metadata)?.[1];
		// Strip quoted metadata before reading states so a placeholder cannot fake one.
		const bare = metadata.replace(/"(?:[^"\\]|\\.)*"/g, '""');
		nodes.push({
			role, index: index === undefined ? undefined : Number(index), depth: Math.floor(indent.length / 2),
			title: title?.[1] || undefined, label: label || undefined,
			identifier: identifier?.[1] ?? identifier?.[2], value: value?.[1], placeholder: placeholder || undefined,
			state: bare.match(/\b(?:disabled|enabled=false|selected|checked|focused|expanded|collapsed|readonly)\b(?:=(?:true|false))?/g)?.join(" ") ?? "",
		});
	}
	return nodes;
}

/** True when the driver reported the control as disabled (`disabled`, `disabled=true` or `enabled=false`). */
export function isDisabled(node: Pick<AXNode, "state">): boolean {
	return /(?:^|\s)(?:disabled(?:=true)?|enabled=false)(?=\s|$)/.test(node.state);
}

const controls = new Set([
	"AXButton", "AXTextField", "AXTextArea", "AXSecureTextField", "AXSearchField", "AXLink", "AXCheckBox",
	"AXMenuItem", "AXMenuBarItem", "AXRadioButton", "AXPopUpButton", "AXComboBox", "AXSlider", "AXStepper",
	"AXIncrementor", "AXSwitch", "AXDisclosureTriangle", "AXTab", "AXMenuButton", "AXColorWell", "AXRow",
]);

// Labelled containers tell two same-named fields apart (a sidebar filter versus a
// recipient field). They are emitted only above a control that is emitted.
const containers = new Set(["AXGroup", "AXOutline", "AXList", "AXTable", "AXTabGroup", "AXToolbar", "AXSheet", "AXDialog", "AXSplitGroup"]);

const maxLines = 64;
const maxCharacters = 3_500;
const maxDepth = 6;

function render(node: AXNode): string {
	const { role, title, label, identifier, value, placeholder, state } = node;
	const fields = [role];
	if (title) fields.push(`"${title}"`);
	if (label && label !== title) fields.push(`(${label})`);
	if (identifier) fields.push(`id=${identifier}`);
	if (value !== undefined && value !== title) fields.push(`= "${value}"`);
	if (placeholder && placeholder !== label && placeholder !== title) fields.push(`placeholder="${placeholder}"`);
	if (state) fields.push(state);
	return fields.join(" ");
}

export function compactAX(nodes: AXNode[], query?: string): string {
	const needle = query?.trim().toLowerCase();
	// Emitted ancestors (for indentation) and labelled containers not yet printed.
	const ancestors: number[] = [];
	const pending: AXNode[] = [];
	// A container named after the window repeats the header; skip it.
	// Labelled containers in scope, so a nested repeat of the same name is not printed twice.
	const scopes: Array<{ depth: number; key: string }> = [];
	const windowTitles = new Set(nodes.filter((node) => node.role === "AXWindow").map((node) => node.title ?? node.label).filter(Boolean));
	const lines: string[] = [];
	const notice = "[AX truncated. Use query to narrow the result.]";
	let size = 0;
	let full = false;
	function push(node: AXNode, body: string): boolean {
		const prefix = "  ".repeat(Math.min(ancestors.length, maxDepth)) + (node.index === undefined ? "" : `[${node.index}] `);
		const line = prefix + (body.length > 240 ? body.slice(0, 239) + "…" : body);
		if (lines.length >= maxLines || size + line.length + 1 + notice.length > maxCharacters) {
			lines.push(notice);
			full = true;
			return false;
		}
		lines.push(line);
		size += line.length + 1;
		ancestors.push(node.depth);
		return true;
	}
	for (const node of nodes) {
		const { role, title, label, value, depth } = node;
		while (ancestors.length && ancestors[ancestors.length - 1] >= depth) ancestors.pop();
		while (pending.length && pending[pending.length - 1].depth >= depth) pending.pop();
		while (scopes.length && scopes[scopes.length - 1].depth >= depth) scopes.pop();
		if (containers.has(role)) {
			const name = title?.trim() || label?.trim();
			const key = `${role}\0${name}`;
			if (name && !windowTitles.has(name) && scopes.at(-1)?.key !== key) pending.push(node);
			if (name) scopes.push({ depth, key });
			continue;
		}
		if (role === "AXStaticText" ? !value?.trim() : !controls.has(role)) continue;
		const body = render(node);
		if (needle && !body.toLowerCase().includes(needle)) continue;
		// Print each still-open labelled container once, directly above its first emitted control.
		for (const container of pending.splice(0)) {
			if (!push(container, render(container))) break;
		}
		if (full || !push(node, body)) break;
	}
	return lines.join("\n");
}

const headerKeys = ["snapshot_id", "ui_tree_revision", "on_current_space", "query", "ax_role"] as const;

/** One model-visible line that names the snapshot behind the indices and its freshness. */
export function snapshotHeader(fields: Record<string, unknown>): string {
	const parts = [`pid=${fields.pid}`, `window_id=${fields.window_id}`];
	for (const key of headerKeys) {
		const value = fields[key];
		if (value === undefined || value === null || value === "") continue;
		const name = key === "snapshot_id" ? "snapshot" : key === "ui_tree_revision" ? "rev" : key;
		parts.push(`${name}=${typeof value === "string" && /\s/.test(value) ? JSON.stringify(value) : value}`);
	}
	const lines = [parts.join(" ")];
	if (fields.on_current_space === false || typeof fields.off_space_staleness === "string") {
		lines.push("⚠ Window is on another Space: this tree may lag the app. Confirm effects with a later read before acting again; an unchanged revision does not prove freshness.");
	}
	return lines.join("\n");
}

export function axResult(result: CuaResult, tree: string, fields: Record<string, unknown>): CuaResult {
	const details = { ...result.details, ...fields, tree_markdown: tree };
	const text = `${snapshotHeader(details)}\n${tree || "(no matching AX controls)"}`;
	return {
		...result, details, structuredContent: details,
		content: [{ type: "text", text }, ...result.content.filter((part) => part.type === "image")],
	};
}
