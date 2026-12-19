import type { CuaResult } from "./client.js";
import { recordedSelector } from "./windows.js";

export type Progress = (text: string) => void;
type Sink = (partial: CuaResult) => void;

const QUIET_MS = 150;
const INTERVAL_MS = 250;
const MAX_CHARS = 80;

function oneLine(text: string, max = MAX_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function progressUpdates(sink: Sink | undefined): { progress?: Progress; close(): void } {
	if (!sink) return { close() {} };
	const started = performance.now();
	let last = -Infinity;
	let latest: string | undefined;
	let shown: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const flush = () => {
		timer = undefined;
		if (closed || latest === undefined || latest === shown) return;
		shown = latest;
		last = performance.now();
		try {
			sink({ content: [{ type: "text", text: latest }], details: {} });
		} catch {
		}
	};
	const progress = (text: string) => {
		if (closed) return;
		latest = oneLine(text);
		if (timer) return;
		const wait = Math.max(started + QUIET_MS, last + INTERVAL_MS) - performance.now();
		if (wait <= 0) return flush();
		timer = setTimeout(flush, wait);
		timer.unref?.();
	};
	return {
		progress,
		close() {
			closed = true;
			if (timer) clearTimeout(timer);
			timer = undefined;
		},
	};
}

export async function reporting<T>(sink: Sink | undefined, run: (progress?: Progress) => Promise<T>): Promise<T> {
	const { progress, close } = progressUpdates(sink);
	try {
		return await run(progress);
	} finally {
		close();
	}
}

export function controlLabel(selector: { title?: string; label?: string; identifier?: string } | undefined): string | undefined {
	const name = selector?.title?.trim() || selector?.label?.trim() || selector?.identifier?.trim();
	return name ? oneLine(name, 40) : undefined;
}

export function stepLabel(tool: string, args: Record<string, unknown>, pid?: unknown, windowId?: unknown): string {
	const name = tool.replace(/^cua_/, "").replace(/_chars$/, "").replace(/_/g, " ");
	let target: string | undefined;
	if (typeof args.name === "string") target = oneLine(args.name, 40);
	else if (typeof args.element_index === "number") {
		target = (typeof pid === "number" && typeof windowId === "number" ? controlLabel(recordedSelector(pid, windowId, args.element_index)) : undefined) ?? `[${args.element_index}]`;
	} else if (typeof args.key === "string" && args.key.length > 1) target = oneLine(args.key, 20);
	else if (Array.isArray(args.keys)) target = oneLine(args.keys.map(String).join("+"), 30);
	return target ? `${name} ${target}` : name;
}
