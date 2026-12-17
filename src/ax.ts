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
	state: string;
}

// cua-driver 0.5.x: - [42] AXButton "Save" (Save file) [id=save actions=[press]]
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
		const label = /^\s*\((.*?)\)(?=\s*(?:=|\[|$))/.exec(rest)?.[1];
		const value = /(?:^|\s)=\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
		const metadata = rest.slice(value ? value.index + value[0].length : 0);
		const identifier = /(?:\[|\s)(?:id|identifier)=(?:"([^"]+)"|([^\s\]]+))/.exec(metadata);
		nodes.push({
			role, index: index === undefined ? undefined : Number(index), depth: Math.floor(indent.length / 2),
			title: title?.[1] || undefined, label: label || undefined,
			identifier: identifier?.[1] ?? identifier?.[2], value: value?.[1],
			state: metadata.match(/\b(?:disabled|selected|checked|focused|expanded|collapsed|readonly)\b(?:=(?:true|false))?/g)?.join(" ") ?? "",
		});
	}
	return nodes;
}

const controls = new Set([
	"AXButton", "AXTextField", "AXTextArea", "AXSecureTextField", "AXSearchField", "AXLink", "AXCheckBox",
	"AXMenuItem", "AXMenuBarItem", "AXRadioButton", "AXPopUpButton", "AXComboBox", "AXSlider", "AXStepper",
	"AXIncrementor", "AXSwitch", "AXDisclosureTriangle", "AXTab", "AXMenuButton", "AXColorWell", "AXRow",
]);

const maxLines = 64;
const maxCharacters = 3_500;
const maxDepth = 6;

export function compactAX(nodes: AXNode[], query?: string): string {
	const needle = query?.trim().toLowerCase();
	const ancestors: number[] = [];
	const lines: string[] = [];
	let size = 0;
	for (const node of nodes) {
		const { index, role, title, label, identifier, value, state, depth } = node;
		while (ancestors.length && ancestors[ancestors.length - 1] >= depth) ancestors.pop();
		if (role === "AXStaticText" ? !value?.trim() : !controls.has(role)) continue;
		const fields = [role];
		if (title) fields.push(`"${title}"`);
		if (label && label !== title) fields.push(`(${label})`);
		if (identifier) fields.push(`id=${identifier}`);
		if (value !== undefined && value !== title) fields.push(`= "${value}"`);
		if (state) fields.push(state);
		const body = fields.join(" ");
		if (needle && !body.toLowerCase().includes(needle)) continue;
		const prefix = "  ".repeat(Math.min(ancestors.length, maxDepth)) + (index === undefined ? "" : `[${index}] `);
		const line = prefix + (body.length > 240 ? body.slice(0, 239) + "…" : body);
		const notice = "[AX truncated. Use query to narrow the result.]";
		if (lines.length >= maxLines || size + line.length + 1 + notice.length > maxCharacters) {
			lines.push(notice);
			break;
		}
		lines.push(line);
		size += line.length + 1;
		ancestors.push(depth);
	}
	return lines.join("\n");
}

export function axResult(result: CuaResult, tree: string, fields: Record<string, unknown>): CuaResult {
	const details = { ...result.details, ...fields, tree_markdown: tree };
	const text = `pid=${fields.pid} window_id=${fields.window_id}\n${tree || "(no matching AX controls)"}`;
	return {
		...result, details, structuredContent: details,
		content: [{ type: "text", text }, ...result.content.filter((part) => part.type === "image")],
	};
}
