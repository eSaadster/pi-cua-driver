import type { CuaResult } from "./client.js";
import { goalTokens } from "./prefilter.js";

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
	pressable?: boolean;
	state: string;
}

// cua-driver 0.5.x: - [42] AXButton "Save" (Save file) [id=save actions=[press]]
// cua-driver 0.76: - [46] AXTextField (Channel or user name) [placeholder="Find…" enabled=false actions=[press]]
// Parse the entire snapshot. The presentation limits below must never hide a
// duplicate from the selector resolver or change the driver's index numbers.
const rowStart = /^\s*(?:[-*] )?(?:\[(?:element_index )?\d+\]\s*)?AX\w+\b/;

function openQuote(text: string): boolean {
	return (text.replace(/\\./g, "").match(/"/g)?.length ?? 0) % 2 === 1;
}

export function joinRows(tree: string, start: RegExp = rowStart): string[] {
	const lines = tree.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		let row = lines[i];
		if (start.test(row) && openQuote(row)) {
			let end = i;
			let joined = row;
			while (++end < lines.length && !start.test(lines[end])) {
				joined += "\n" + lines[end];
				if (!openQuote(joined)) break;
			}
			if (end < lines.length && !openQuote(joined)) {
				row = joined;
				i = end;
			}
		}
		out.push(row);
	}
	return out;
}

export function parseAX(tree: string): AXNode[] {
	const nodes: AXNode[] = [];
	for (const line of joinRows(tree)) {
		const match = /^(\s*)(?:[-*] )?(?:\[(?:element_index )?(\d+)\]\s*)?(AX\w+)\b([\s\S]*)$/.exec(line);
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
			...(role === "AXDisclosureTriangle" && { pressable: /(?:^|\s)actions=\[[^\]]*\b(?:press|AXPress)\b/.test(bare) }),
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
const maxRow = 240;
const maxWideRow = 2_000;
const editable = new Set(["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]);

function flat(text: string): string {
	return text.replace(/\r?\n/g, "\\n");
}

function render(node: AXNode): string {
	const { role, title, label, identifier, value, placeholder, state } = node;
	const fields = [role];
	if (title) fields.push(`"${flat(title)}"`);
	if (label && label !== title) fields.push(`(${flat(label)})`);
	if (identifier) fields.push(`id=${identifier}`);
	if (value !== undefined && value !== title) fields.push(`= "${flat(value)}"`);
	if (placeholder && placeholder !== label && placeholder !== title) fields.push(`placeholder="${flat(placeholder)}"`);
	if (state) fields.push(state);
	return fields.join(" ");
}

export interface CompactOptions {
	/** "full" (default) keeps the existing tree-order view. "actionable" lists controls only. */
	view?: "full" | "actionable";
	/** Goal text used to rank actionable controls whose label matches it first. */
	goal?: string;
	/** Include static text rows. In "full" view default true; in "actionable" view default only when query is set. */
	includeStaticText?: boolean;
}

export function queryMatcher(query: string | undefined): ((node: AXNode) => boolean) | undefined {
	const needles = (query ?? "").toLowerCase().split("|").map((part) => part.trim()).filter(Boolean);
	if (!needles.length) return;
	return (node) => {
		const body = render(node).toLowerCase();
		return needles.some((needle) => body.includes(needle));
	};
}

function renderCompact(nodes: AXNode[], query: string | undefined, allowStatic: boolean): string {
	const matches = queryMatcher(query);
	const needle = matches !== undefined;
	const hit = (text: string) => !!matches && (query ?? "").toLowerCase().split("|").some((part) => part.trim() && text.toLowerCase().includes(part.trim()));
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
	function push(node: AXNode, body: string, limit = maxRow): boolean {
		const prefix = "  ".repeat(Math.min(ancestors.length, maxDepth)) + (node.index === undefined ? "" : `[${node.index}] `);
		const line = prefix + (body.length > limit ? body.slice(0, limit - 1) + "…" : body);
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
			if (needle && node.index !== undefined && name && !windowTitles.has(name) && hit(render(node))) {
				for (const container of pending.splice(0)) {
					const shown = render(container);
					if (!push(container, shown, hit(shown) ? maxWideRow : maxRow)) break;
				}
				if (full || !push(node, render(node), maxWideRow)) break;
				scopes.push({ depth, key });
				continue;
			}
			if (name && !windowTitles.has(name) && scopes.at(-1)?.key !== key) pending.push(node);
			if (name) scopes.push({ depth, key });
			continue;
		}
		if (role === "AXStaticText" ? (!allowStatic || !value?.trim()) : !controls.has(role)) continue;
		const body = render(node);
		if (needle && !hit(body)) continue;
		// Print each still-open labelled container once, directly above its first emitted control.
		for (const container of pending.splice(0)) {
			const shown = render(container);
			if (!push(container, shown, needle && hit(shown) ? maxWideRow : maxRow)) break;
		}
		if (full || !push(node, body, needle || editable.has(role) ? maxWideRow : maxRow)) break;
	}
	return lines.join("\n");
}

function nodeText(node: AXNode): string {
	return [node.title, node.label, node.value, node.placeholder, node.identifier].filter((part): part is string => Boolean(part)).join(" ");
}

export function compactAX(nodes: AXNode[], query?: string, options: CompactOptions = {}): string {
	if (options.view !== "actionable") {
		// Default stays byte-for-byte the tree-order view. Only an explicit
		// includeStaticText:false drops text rows here.
		return renderCompact(nodes, query, options.includeStaticText !== false);
	}
	const includeStatic = options.includeStaticText ?? Boolean(query?.trim());
	const goalSet = new Set(goalTokens(options.goal ?? ""));
	const actionable = nodes.filter((node) => controls.has(node.role));
	let matched: AXNode[] = [];
	let rest: AXNode[] = actionable;
	if (goalSet.size && actionable.length) {
		// The goal and the labels are untrusted strings; this only orders rows.
		// A matching label is shown first, the rest stay available below it, so
		// nothing is hidden from the model that the full view would show.
		const scored = actionable.map((node, index) => {
			let hits = 0;
			for (const word of new Set(goalTokens(nodeText(node)))) if (goalSet.has(word)) hits++;
			return { node, index, hits };
		});
		if (scored.some(({ hits }) => hits > 0)) {
			matched = scored.filter(({ hits }) => hits > 0).sort((a, b) => b.hits - a.hits || a.index - b.index).map(({ node }) => node);
			rest = scored.filter(({ hits }) => hits === 0).map(({ node }) => node);
		}
	}
	const groups: Array<{ header: string; body: string }> = [];
	const matchedBody = matched.length ? renderCompact(matched, query, false) : "";
	const restBody = rest.length ? renderCompact(rest, query, false) : "";
	if (matchedBody) groups.push({ header: "# matching controls", body: matchedBody });
	if (restBody) groups.push({ header: matchedBody ? "# other controls" : "", body: restBody });
	if (includeStatic) {
		const statics = nodes.filter((node) => node.role === "AXStaticText" && node.value?.trim());
		const staticBody = statics.length ? renderCompact(statics, query, true) : "";
		if (staticBody) groups.push({ header: groups.length ? "# text" : "", body: staticBody });
	}
	return groups.map(({ header, body }) => header ? `${header}\n${body}` : body).join("\n");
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
		lines.push("⚠ Window is on another Space: this tree may lag the app. Confirm effects with a later read before acting again; an unchanged revision does not prove freshness. Input is still delivered there in the background: go on with the task, and ask the user to bring the window forward only when a read says Stop.");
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
