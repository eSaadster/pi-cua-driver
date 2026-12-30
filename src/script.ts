import { discardVisual } from "./escalate.js";
import { callTool, type CuaResult } from "./client.js";
import { DEFAULT_SESSION as session } from "./protocol.js";
import { sensitive } from "./decision-targets.js";
import { sendButton } from "./guards.js";
import { refuse } from "./native.js";
import type { Progress } from "./progress.js";
import { unsupported } from "./steps.js";
import { isRecording } from "./trajectory.js";
import { knownOffSpace, markUnverified, reconcileBlock, settleReads, withSettled } from "./windows.js";

const shadowed = ["app", "sleep", "cua", "globalThis", "Function"];
const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => unknown;

const facade = `
const lock = (proto) => Object.defineProperty(proto, "constructor", { value: undefined, writable: false, configurable: false });
for (const sample of [function () {}, async function () {}, function* () {}, async function* () {}]) lock(Object.getPrototypeOf(sample));
globalThis.eval = undefined;
for (const kind of [Object, Array, String, Number, Boolean, RegExp, Promise, Error, Map, Set]) { Object.freeze(kind.prototype); Object.freeze(kind); }
Object.freeze(Function.prototype);
const matches = RegExp.prototype.test.call.bind(RegExp.prototype.test);
const text = String;
const split = (value) => text(value).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
const guarded = (hit) => {
	const role = text(hit.role ?? "");
	const label = text(hit.label ?? "").trim();
	if (!label) throw new Error("Blocked: the control has no name to check.");
	if (matches(/secure/i, role) || matches(SENSITIVE, split(label)) || matches(SEND, label)) throw new Error("Blocked: " + role + " " + JSON.stringify(label) + " is a sensitive control. End the script before it and use cua_click after a read.");
	if (hit.enabled === false) throw new Error(role + " " + JSON.stringify(label) + " is disabled.");
};
const selector = (target) => {
	if (typeof target !== "object" || target === null) throw new Error("A target is {role, name, nth?}.");
	const { role, name, nth } = target;
	if (typeof role !== "string" || typeof name !== "string" || !name.trim()) throw new Error("A target needs role and name.");
	if (nth !== undefined && !(Number.isInteger(nth) && nth >= 0)) throw new Error("nth counts from 0.");
	return { role, name, nth };
};
const build = (raw, nap, home) => {
	const state = { acted: 0 };
	const find = async (target) => {
		const { role, name, nth } = selector(target);
		await raw.waitFor({ role, name, timeout_ms: 3000 });
		const look = async () => (await raw.query({ role, name })).filter((hit) => typeof hit.element_token === "string" && (hit.window?.window_id ?? home) === home);
		let hits = await look();
		for (let tries = 0; nth === undefined && hits.length !== 1 && tries < 3 && hits.filter((hit) => hit.label === name).length !== 1; tries++) {
			await nap(150);
			hits = await look();
		}
		if (nth === undefined && hits.length > 1) {
			const exact = hits.filter((hit) => hit.label === name);
			if (exact.length === 1) hits = exact;
		}
		if (nth === undefined && hits.length !== 1) throw new Error("Expected one " + role + " " + JSON.stringify(name) + ", found " + hits.length + (hits.length ? ": " + JSON.stringify(hits.slice(0, 5).map((hit) => hit.label ?? "")) + ". Give the full name or nth" : ""));
		const hit = hits[nth ?? 0];
		if (!hit) throw new Error("No " + role + " " + JSON.stringify(name) + " at nth " + nth + ".");
		guarded(hit);
		return hit.element_token;
	};
	const act = (run) => { state.acted++; return run(); };
	const only = (value, keys) => {
		const out = {};
		for (const key of keys) if (value && value[key] !== undefined) out[key] = value[key];
		return out;
	};
	const app = {
		query: async (q) => raw.query(only(q, ["role", "name", "text"])),
		waitFor: async (q) => raw.waitFor(only(q, ["role", "name", "text", "gone", "value", "timeout_ms"])),
		read: async (options) => {
			const got = await raw.getState({ ...only(options, ["query", "max_elements"]), include_screenshot: false });
			return got.tree_markdown ?? "";
		},
		click: async (target) => { const token = await find(target); await act(() => raw.click(token)); },
		doubleClick: async (target) => { const token = await find(target); await act(() => raw.doubleClick(token)); },
		setValue: async (target, value) => { const token = await find(target); const next = text(value); await act(() => raw.setValue(token, next)); },
		typeText: async (value, target) => {
			const next = text(value);
			if (matches(/[\\r\\n]/, next)) throw new Error("Blocked: typed line breaks can send a message.");
			const token = await find(target);
			await act(() => raw.typeText(next, token));
		},
		pressKey: async (key) => {
			const next = text(key).toLowerCase();
			if (!matches(/^(?:tab|escape|up|down|left|right|home|end|pageup|pagedown)$/, next)) throw new Error("Blocked: scripts can press only tab, escape, arrows, home, end, pageup and pagedown.");
			await act(() => raw.pressKey(next));
		},
		scroll: async (target, direction, amount) => {
			const { role, name } = selector(target);
			const way = text(direction);
			const by = amount === undefined ? 1 : Number(amount);
			await act(() => raw.scroll({ role, name }, way, by));
		},
	};
	return { app: Object.freeze(app), sleep: async (ms) => nap(Math.min(Math.max(Number(ms) || 0, 0), 10000)), state };
};
`.replace("SENSITIVE", () => String(sensitive)).replace("SEND", () => String(sendButton));

export function guardedScript(script: string, pid: number, window_id: number): string {
	new AsyncFunction(...shadowed, `"use strict";\n${script}\n`);
	return `${facade}
const target = build(await cua.getApp({ pid: ${Number(pid)}, windowId: ${Number(window_id)} }), cua.sleep.bind(cua), ${Number(window_id)});
try {
	const value = await (async function (${shadowed.join(", ")}) {"use strict";
${script}
}).call(undefined, target.app, target.sleep);
	return { ok: true, value, acted: target.state.acted };
} catch (error) {
	return { ok: false, error: String(error && error.message || error).slice(0, 1000), acted: target.state.acted };
}`;
}

export async function runScript(params: { pid: number; window_id: number; script: string; timeout_ms?: number }, signal?: AbortSignal, progress?: Progress): Promise<CuaResult> {
	const { pid, window_id, script, timeout_ms = 30_000 } = params;
	if (isRecording()) return refuse("Stop the recording before cua_run_script: recorded workflows need one action per call.");
	const blocked = reconcileBlock(pid);
	if (blocked) return refuse(blocked);
	let guarded: string;
	try {
		guarded = guardedScript(script, pid, window_id);
	} catch (error) {
		return refuse(`The script does not parse, so nothing ran: ${error instanceof Error ? error.message : error}`);
	}
	discardVisual();
	progress?.("driver running the script");
	let result: CuaResult;
	try {
		result = await callTool("run_script", { script: guarded, timeout_ms, session }, { signal, timeout: timeout_ms + 10_000, raw: true });
	} catch (error) {
		signal?.throwIfAborted();
		markUnverified(pid, "run_script", knownOffSpace(pid), { reason: "lost" });
		throw error;
	}
	const missing = unsupported(result, "run_script");
	if (missing) return missing;
	const done = typeof result.details.value === "object" && result.details.value ? result.details.value as { ok?: boolean; value?: unknown; error?: string; acted?: number } : undefined;
	const known = typeof done?.acted === "number";
	const failure = result.details.error as { message?: unknown } | undefined;
	const part = result.content.find((item) => item.type === "text");
	const why = done?.error ?? (typeof failure?.message === "string" ? failure.message : part?.type === "text" ? part.text : "driver error");
	const ok = !result.isError && done?.ok === true;
	const output = ok ? (JSON.stringify(done.value) ?? "undefined") : "";
	const head = ok
		? `Script finished after ${done.acted} action(s). Returned: ${output.length > 8_000 ? `${output.slice(0, 8_000)}… [cut: return less]` : output}`
		: `Script stopped: ${why.slice(0, 1_000).replace(/\.$/, "")}. ${known ? `${done!.acted} action(s) ran before that.` : "Some actions may have run."} Do not run it again as is.`;
	const details = { pid, window_id, ok, acted: done?.acted, ...(!ok && { error: why.slice(0, 1_000) }) };
	const out: CuaResult = { content: [{ type: "text", text: head }], details, structuredContent: details, ...(!ok && { isError: true }) };
	if (known && !done!.acted) return out;
	markUnverified(pid, "run_script", knownOffSpace(pid));
	return withSettled(out, await settleReads(pid, window_id, signal, progress));
}
