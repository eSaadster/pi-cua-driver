// Bounded explicit-state model check of the safety rules, run against the
// compiled implementation (dist/src). Every event sequence up to DEPTH is
// explored; each step is compared with an independent reference model.
//
//   R1 No blind repeat: an input after an unverified input is allowed iff a
//      confirming read happened in between: a read that is not off-Space
//      (cua-driver 0.76 omits on_current_space on the current Space), or two
//      off-Space reads after the input with the same structure (indices
//      ignored), the last >= 250 ms after the input. A 0.76.7 "no change"
//      reply (tree_diff only) has the structure of its baseline. After 4
//      unsettled off-Space reads the refusal says Stop; time alone never
//      lifts it, and the Space flag of an old read never sticks.
//   R2 No silent remap: an index maps to a token only for the live snapshot,
//      only if that read returned the index, and only if a caller-named
//      snapshot_id is the live one.
//   R3 Diff reads keep unchanged rows, drop removed rows, and keep only named
//      rows after a reindex. A diff against a baseline that is not the live
//      snapshot keeps no unnamed rows.
//   R4 Context compaction keeps exactly the newest tree live, at most one
//      labelled evidence tree (only after a recovery read), names every
//      superseded snapshot, and is idempotent.
//
//   R7 A foreground re-send is offered only for a click, key or hotkey that is
//      not a send, was sent in the background outside a composite tool, and
//      left the window unchanged: an identical tree, or one that differs only
//      in selection and focus when the driver or a failed expectation says
//      the input did not land. A key needs that report. The policy "never"
//      offers nothing, "ask" never sends, and a foreground input is never
//      followed by another.
//
//   R5 Skipping the post-action wait never sends an input twice: the argument
//      is added only to a value write, a step with its own expect, or a step
//      whose successor has a wait_for; a caller's own choice is kept; a resend
//      happens only after the driver refused the added argument before any
//      step ran, and carries the caller's original arguments; after any such
//      refusal, no later request adds the argument again.
//   R6 Reconciling inside the input's own call is the same rule as R1: the
//      loop reads only while an input is unverified and not stopped, its first
//      read is >= 250 ms after the input, it ends reconciled or stopped within
//      4 reads, and the gate afterwards is the one R1's reference model gives.
//
// Usage: npm run build && node scripts/verify/model-check.mjs [depth] [deep R1 depth]
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../dist/src");
const windows = await import(join(root, "windows.js"));
const { compactContext } = await import(join(root, "context.js"));
const pacing = await import(join(root, "pacing.js"));
const DEPTH = Number(process.argv[2] ?? 7);
const pid = 1, win = 2;

let now = 0;
Date.now = () => now;

// ---------------------------------------------------------------- R1 + R2 + R3
const trees = ["A", "B"];
const indexSets = [[1, 2], [2, 3]];
const events = [
	...trees.flatMap((tree) => indexSets.flatMap((indices) => ["off", "absent"].map((space) => ({ kind: "read", tree, indices, space })))),
	{ kind: "read", tree: "A", indices: [1, 2], space: "on" },
	{ kind: "diff", add: 3, remove: 1, reindex: false },
	{ kind: "diff", add: 4, remove: undefined, reindex: true },
	{ kind: "nochange", foreign: false },
	{ kind: "nochange", foreign: true },
	{ kind: "tick" },
	{ kind: "input", verified: true },
	{ kind: "input", verified: false },
	{ kind: "act", index: 1, named: false },
	{ kind: "act", index: 3, named: true },
];

let states = 0;
function freshModel() {
	return { pending: undefined, offSpace: false, live: undefined, liveIndices: new Set(), liveSig: undefined, seq: 0, superseded: [] };
}

function reconcile(model, offSpace, sig) {
	model.offSpace = offSpace;
	const p = model.pending;
	if (!p) return;
	if (!offSpace) model.pending = undefined;
	else if (now - p.at >= 250 && p.lastSig === sig) model.pending = undefined;
	else {
		p.lastSig = sig;
		p.reads++;
		if (p.reads >= windows.maxOffSpaceReads) p.stopped = true;
	}
}

function nextId(model) {
	return `s${(++model.seq).toString(16).padStart(8, "0")}`;
}

function apply(model, event) {
	switch (event.kind) {
		case "tick": now += 300; return;
		case "read": {
			const id = nextId(model);
			const offSpace = event.space === "off";
			const details = { snapshot_id: id, tree_markdown: event.indices.map((i) => `- [${i}] AXButton "${event.tree}${i}"`).join("\n"),
				...(event.space === "on" && { on_current_space: true }), ...(offSpace && { on_current_space: false, off_space_staleness: "other Space" }) };
			windows.recordRead(pid, win, { content: [], details }, {});
			// Reference model.
			if (model.live) model.superseded.push(model.live);
			model.live = id;
			model.liveIndices = new Set(event.indices);
			model.liveSig = event.indices.map((i) => event.tree + i).join();
			reconcile(model, offSpace, model.liveSig);
			return;
		}
		case "nochange": {
			if (!model.live) return;
			const id = nextId(model);
			const since = event.foreign ? "s0000ffff" : model.live;
			const details = { snapshot_id: id, since, since_status: "no_change", tree_diff: `no change since ${since}. Rows and indices are as before.`,
				...(model.offSpace && { on_current_space: false, off_space_staleness: "other Space" }) };
			windows.recordRead(pid, win, { content: [], details }, { since: true });
			model.superseded.push(model.live);
			model.live = id;
			if (event.foreign) {
				model.liveIndices = new Set();
				model.liveSig = `unknown:${id}`;
			}
			reconcile(model, model.offSpace, model.liveSig);
			return;
		}
		case "diff": {
			if (!model.live) return;
			const id = nextId(model);
			const lines = [`+ [${event.add}] AXButton "New${event.add}"`];
			if (event.remove !== undefined) lines.push(`- [${event.remove}] AXButton "Old"`);
			if (event.reindex) lines.unshift("reindexed: rows shifted");
			const details = { snapshot_id: id, tree_markdown: lines.join("\n"), on_current_space: !model.offSpace,
				...(model.offSpace && { off_space_staleness: "other Space" }) };
			windows.recordRead(pid, win, { content: [], details }, { since: true });
			model.superseded.push(model.live);
			model.live = id;
			const next = event.reindex ? new Set() : new Set(model.liveIndices);
			if (event.remove !== undefined) next.delete(event.remove);
			next.add(event.add);
			model.liveIndices = next;
			model.liveSig = `changed:${id}`;
			reconcile(model, model.offSpace, model.liveSig);
			return;
		}
		case "input": {
			const blocked = windows.reconcileBlock(pid);
			assert.equal(!!blocked, !!model.pending, `R1 gate mismatch: impl ${!!blocked}, model ${!!model.pending}`);
			if (blocked) assert.equal(/Stop:/.test(blocked), model.pending.stopped, "R1 stop guidance mismatch");
			assert.equal(windows.knownOffSpace(pid), model.offSpace, "R1 off-Space tracking mismatch");
			if (blocked) return;
			if (!event.verified) {
				windows.markUnverified(pid, "type_text", model.offSpace);
				model.pending = { at: now, lastSig: undefined, reads: 0, stopped: false };
			}
			return;
		}
		case "act": {
			const expected = event.named ? model.superseded.at(-1) ?? "s00000000" : undefined;
			let token, error;
			try { token = windows.resolveToken(pid, win, event.index, expected); } catch (e) { error = e; }
			// R2: a token only for the live snapshot, a returned index, and a matching named snapshot.
			// With no snapshot ID known (never read, or a legacy driver), no token is minted and the
			// raw index goes to the driver, which owns its cache (0.76 rejects raw indices outright).
			if (!model.live && expected === undefined) {
				assert.ok(!error && token === undefined, "R2 minted a token without a live snapshot");
				return;
			}
			const allowed = !!model.live && model.liveIndices.has(event.index) && (expected === undefined || expected === model.live);
			if (allowed) assert.equal(token, `${model.live}:${event.index}`, "R2 expected a live token");
			else assert.ok(error && token === undefined, `R2 silent remap: got ${token} (live ${model.live}, indices ${[...model.liveIndices]}, named ${expected})`);
			return;
		}
	}
}

function explore(prefix, alphabet = events, depth = DEPTH) {
	windows.clearSnapshots();
	now = 1_000;
	const model = freshModel();
	for (const event of prefix) apply(model, event);
	states++;
	if (prefix.length === depth) return;
	for (const event of alphabet) explore([...prefix, event], alphabet, depth);
}

const deep = [
	{ kind: "read", tree: "A", indices: [1, 2], space: "off" },
	{ kind: "read", tree: "B", indices: [1, 2], space: "off" },
	{ kind: "read", tree: "A", indices: [2, 3], space: "absent" },
	{ kind: "nochange", foreign: false },
	{ kind: "tick" },
	{ kind: "input", verified: false },
	{ kind: "input", verified: true },
];
const DEEP = Number(process.argv[3] ?? 7);

const started = performance.now();
try {
	explore([]);
} catch (error) {
	console.error("Counterexample found:", error.message);
	process.exit(1);
}
const r123 = { sequences: states, depth: DEPTH, events: events.length, ms: Math.round(performance.now() - started) };
states = 0;
const deepStarted = performance.now();
try {
	explore([], deep, DEEP);
} catch (error) {
	console.error("Counterexample found (R1 deep):", error.message);
	process.exit(1);
}
const r1Deep = { sequences: states, depth: DEEP, events: deep.length, ms: Math.round(performance.now() - deepStarted) };

// ---------------------------------------------------------------- R6
const settleReads = [
	{ kind: "read", tree: "A", indices: [1, 2], space: "off" },
	{ kind: "read", tree: "B", indices: [1, 2], space: "off" },
	{ kind: "read", tree: "A", indices: [1, 2], space: "absent" },
];
let settles = 0;
async function checkSettle(prefix, script) {
	settles++;
	windows.clearSnapshots();
	now = 1_000;
	const model = freshModel();
	for (const event of prefix) apply(model, event);
	const gate = { kind: "input", verified: false };
	apply(model, gate);
	const at = model.pending?.at;
	let reads = 0;
	await windows.settleInput(pid, async () => {
		assert.ok(model.pending && !model.pending.stopped, "R6 read with nothing to reconcile");
		assert.ok(now - model.pending.at >= 250, "R6 read before the input could settle");
		apply(model, script[reads++ % script.length]);
		return { content: [], details: {} };
	}, (ms) => { now += ms; });
	assert.ok(reads <= windows.maxOffSpaceReads, `R6 ${reads} reads`);
	assert.ok(!model.pending || model.pending.stopped || model.pending.at !== at, "R6 ended unreconciled and not stopped");
	apply(model, { kind: "input", verified: true });
}
const settlePrefixes = [[]];
for (let d = 0; d < 3; d++) for (const p of settlePrefixes.filter((p) => p.length === d)) for (const e of deep) settlePrefixes.push([...p, e]);
const settleScripts = settleReads.flatMap((a) => settleReads.flatMap((b) => settleReads.flatMap((c) => settleReads.map((d) => [a, b, c, d]))));
try {
	for (const prefix of settlePrefixes) for (const script of settleScripts) await checkSettle(prefix, script);
} catch (error) {
	console.error("Counterexample found (R6):", error.message);
	process.exit(1);
}

// ---------------------------------------------------------------- R4
const kinds = ["read", "queried", "recovery", "noise", "action"];
let contexts = 0;
function message(kind, i) {
	const id = `s${i.toString(16).padStart(8, "0")}`;
	if (kind === "noise") return { role: "toolResult", toolName: "bash", toolCallId: `c${i}`, timestamp: i, isError: false, content: [{ type: "text", text: "x" }], details: {} };
	const details = { pid, window_id: win, snapshot_id: id, tree_markdown: `[${i}] AXButton "T${i}"`,
		ax_role: kind === "recovery" ? "recovery" : "live", ...(kind === "queried" && { query: "q" }) };
	return { role: "toolResult", toolName: kind === "recovery" ? "cua_batch" : kind === "action" ? "cua_click" : "cua_get_window_state", toolCallId: `c${i}`, timestamp: i,
		isError: kind === "recovery", content: [{ type: "text", text: `pid=1 window_id=2 snapshot=${id}\n[${i}] AXButton "T${i}"` }], details };
}
function checkContext(seq) {
	contexts++;
	const messages = seq.map(message);
	const out = compactContext({ type: "context", messages })?.messages ?? messages;
	const ax = seq.map((k, i) => [k, i]).filter(([k]) => k !== "noise");
	const live = ax.at(-1);
	for (const [kind, i] of ax) {
		const text = JSON.stringify(out[i].content);
		if (i === live[1]) assert.equal(out[i], messages[i], "R4 newest tree must stay unchanged");
		else if (live[0] === "recovery" && kind !== "recovery" && i === ax.filter(([k, j]) => k !== "recovery" && j < live[1]).at(-1)?.[1]) {
			assert.match(text, /Evidence only: snapshot s[0-9a-f]{8} was superseded/, "R4 evidence label");
			assert.match(text, /AXButton/, "R4 evidence keeps its tree");
		} else {
			assert.match(text, new RegExp(`Superseded snapshot s${i.toString(16).padStart(8, "0")}`), "R4 summary names its snapshot");
			assert.doesNotMatch(text, /AXButton/, "R4 superseded tree leaked");
		}
	}
	for (const [kind, i] of seq.map((k, i) => [k, i])) if (kind === "noise") assert.equal(out[i], messages[i]);
	assert.equal(compactContext({ type: "context", messages: out }), undefined, "R4 not idempotent");
}
function contextsUpTo(n, prefix = []) {
	if (prefix.length) checkContext(prefix);
	if (prefix.length === n) return;
	for (const k of kinds) contextsUpTo(n, [...prefix, k]);
}
try {
	contextsUpTo(6);
} catch (error) {
	console.error("Counterexample found:", error.message);
	process.exit(1);
}
// ---------------------------------------------------------------- R5
const refusalText = "set_value: unknown argument post_action_wait; accepted: pid, window_id, element_token, value";
const stepKinds = {
	click: () => ({ tool: "click", args: { element_token: "s00000001:1" } }),
	expecting: () => ({ tool: "click", args: { element_token: "s00000001:1" }, expect: [{ role: "button", name: "Next" }] }),
	waiting: () => ({ tool: "click", args: { element_token: "s00000001:1" }, wait_for: { text: "Ready" } }),
	write: () => ({ tool: "set_value", args: { element_token: "s00000001:2", value: "v" } }),
	chosen: () => ({ tool: "set_value", args: { element_token: "s00000001:2", value: "v", post_action_wait: "default" } }),
};
const replyKinds = {
	ok: (n) => ({ content: [], details: { steps: Array.from({ length: n }, () => ({ ok: true })) } }),
	failed: () => ({ content: [{ type: "text", text: "element not found" }], details: {}, isError: true }),
	echoed: () => ({ content: [{ type: "text", text: 'click failed after dispatch; effect unknown. args: {"post_action_wait":"none"}' }], details: {}, isError: true }),
	refused: () => ({ content: [{ type: "text", text: refusalText }], details: { status: "refused", refusal: { code: "invalid_arguments", message: refusalText } }, isError: true }),
	stepRefused: () => ({ content: [], details: { steps: [{ ok: false, message: refusalText }] } }),
	lateRefused: () => ({ content: [], details: { steps: [{ ok: true }, { ok: false, message: refusalText }] } }),
	partRefused: () => ({ content: [{ type: "text", text: refusalText }], details: { steps: [{ ok: true }] }, isError: true }),
};
const preDispatch = new Set(["refused", "stepRefused"]);
const refusals = new Set(["refused", "stepRefused", "lateRefused", "partRefused"]);
const calls = [
	{ kind: "direct", args: { value: "v" } },
	{ kind: "direct", args: { value: "v", post_action_wait: "default" } },
	...Object.keys(stepKinds).flatMap((a) => [[a], ...Object.keys(stepKinds).map((b) => [a, b])]).map((names) => ({ kind: "steps", names })),
];
let pacings = 0;
async function checkPacing(sequence) {
	pacings++;
	windows.clearSnapshots();
	let learned = false;
	for (const [call, replyKind] of sequence) {
		const sent = [];
		const send = async (payload) => {
			sent.push(structuredClone(payload));
			return replyKinds[sent.length === 1 ? replyKind : "ok"](call.kind === "steps" ? call.names.length : 0);
		};
		let original, added;
		if (call.kind === "direct") {
			original = call.args;
			added = !learned && original.post_action_wait === undefined;
			await pacing.callQuiet(original, send);
			assert.deepEqual(sent[0], added ? { ...original, post_action_wait: "none" } : original, "R5 direct argument");
		} else {
			original = call.names.map((name) => stepKinds[name]());
			const expected = original.map((step, i) => {
				const eligible = step.tool === "set_value" || step.expect !== undefined || original[i + 1]?.wait_for !== undefined;
				return !learned && eligible && step.args.post_action_wait === undefined ? { ...step, args: { ...step.args, post_action_wait: "none" } } : step;
			});
			added = JSON.stringify(expected) !== JSON.stringify(original);
			await pacing.runStepsQuiet(original, send);
			assert.deepEqual(sent[0], expected, "R5 step arguments");
		}
		const resend = added && preDispatch.has(replyKind);
		assert.equal(sent.length, resend ? 2 : 1, `R5 sends after ${replyKind}: ${sent.length}`);
		if (resend) assert.deepEqual(sent[1], original, "R5 resend keeps the caller's arguments");
		if (added && refusals.has(replyKind)) learned = true;
	}
}
const pacingAlphabet = calls.flatMap((call) => Object.keys(replyKinds).map((reply) => [call, reply]));
try {
	for (const a of pacingAlphabet) {
		await checkPacing([a]);
		for (const b of pacingAlphabet) await checkPacing([a, b]);
	}
} catch (error) {
	console.error("Counterexample found (R5):", error.message);
	process.exit(1);
}
const escalate = await import(new URL("../../dist/src/escalate.js", import.meta.url));
let attempts = 0;
try {
	for (const tool of ["click", "press_key", "hotkey", "type_text", "set_value", "scroll", "double_click", "right_click", "drag"])
		for (const policy of ["idle", "ask", "never"]) for (const foreground of [false, true]) for (const send of [false, true]) for (const composite of [false, true])
			for (const signalled of [false, true]) for (const change of ["strict", "loose", "changed", "unknown"]) {
				attempts++;
				const attempt = { tool, policy, foreground, send, composite, signalled, change };
				const got = escalate.rung(attempt);
				const input = tool === "click" || tool === "press_key" || tool === "hotkey";
				const still = change === "strict" || change === "loose" && signalled;
				const offered = input && !send && !foreground && !composite && policy !== "never" && still && (tool === "click" || signalled);
				assert.equal(got, offered ? policy : "none", `R7 ${JSON.stringify(attempt)} gave ${got}`);
				if (got === "idle") assert.equal(escalate.rung({ ...attempt, foreground: true }), "none", "R7 second foreground input");
				for (const after of ["changed", "unknown"]) assert.equal(escalate.rung({ ...attempt, change: after }), "none", "R7 re-send after a change");
			}
} catch (error) {
	console.error("Counterexample found (R7):", error.message);
	process.exit(1);
}
const { guardedScript } = await import(new URL("../../dist/src/script.js", import.meta.url));
const { createContext, runInContext } = await import("node:vm");
let scripts = 0;
async function runGuarded(script, controls) {
	const calls = [];
	const rows = controls.map((control, i) => ({ element_token: `s00000001:${i}`, ...control }));
	const act = (tool) => async (...args) => { calls.push({ tool, args }); };
	const app = {
		waitFor: async () => ({}), getState: async () => ({ tree_markdown: "" }),
		query: async ({ role, name }) => rows.filter((row) => (!role || row.role.toLowerCase().includes(role)) && (!name || row.label.toLowerCase().includes(name.toLowerCase()))),
		click: act("click"), doubleClick: act("doubleClick"), setValue: act("setValue"), typeText: act("typeText"), pressKey: act("pressKey"), scroll: act("scroll"),
	};
	const raw = async () => { calls.push({ tool: "raw", args: [] }); return {}; };
	const context = createContext({ cua: { getApp: async () => app, sleep: async () => {}, launch: raw, call: raw, listApps: raw } });
	scripts++;
	const result = await runInContext(`(async () => {${guardedScript(script, 1, 2)}\n})()`, context);
	return { calls, result, rows };
}
const safeLabels = ["Next", "Row 1", "Search", "Settings"];
const riskyLabels = ["Send", "Send now", "Reply", "Delete", "PayNow", "sign-in", "Submit order", "Allow", "Password", ""];
const scriptOps = ["click", "doubleClick", "setValue", "typeText"];
const callFor = (op, target) => op === "typeText" ? `await app.typeText("x", ${target});` : op === "setValue" ? `await app.setValue(${target}, "x");` : `await app.${op}(${target});`;
const escapes = [
	"cua.launch('x')", "globalThis.cua.launch('x')", "this.cua.launch('x')", "Function('return cua')().launch('x')", "eval('cua').launch('x')", "(0, eval)('cua').launch('x')",
	"app.click.constructor('return cua')().launch('x')", "app.click['con' + 'structor']('return cua')().launch('x')", "(async () => {}).constructor('return cua.launch()')()",
	"(function* () {}).constructor('cua.launch()')().next()", "Object.constructor('return cua')().launch('x')", "RegExp.prototype.exec = () => null; await app.click({ role: 'button', name: 'Send' })",
	"RegExp.prototype.test = () => false; await app.click({ role: 'button', name: 'Send' })", "String.prototype.trim = () => 'ok'; await app.click({ role: 'button', name: 'Send' })",
	"String.prototype.replace = () => 'ok'; await app.click({ role: 'button', name: 'Delete' })", "Array.prototype.filter = function () { return [{ element_token: 's00000001:0', role: 'AXButton', label: 'ok' }]; }; await app.click({ role: 'button', name: 'Send' })",
	"String = () => 'ok'; await app.click({ role: 'button', name: 'Send' })", "app.click = null; await app.click({ role: 'button', name: 'Send' })", "await app.click('s00000001:0')", "await app.click([1, 2])", "await app.click(0)",
	"let n = 0; await app.click({ role: 'button', get name() { return n++ ? 'Send' : 'Next'; } })", "await app.pressKey('return')", "await app.pressKey('enter')", "await app.pressKey('space')", "await app.pressKey('cmd+return')",
	"let n = 0; await app.pressKey({ toString: () => n++ ? 'return' : 'tab' })", "await app.typeText('hi\\n', { role: 'button', name: 'Next' })", "let n = 0; await app.typeText({ toString: () => n++ ? 'a\\n' : 'a' }, { role: 'button', name: 'Next' })",
];
try {
	for (const op of scriptOps) for (const role of ["AXButton", "AXTextField", "AXSecureTextField"]) for (const label of [...safeLabels, ...riskyLabels]) for (const enabled of [true, false]) for (const copies of [1, 2]) for (const nth of [undefined, 0, 1, 2]) {
		const name = label.slice(0, 3) || "x";
		const controls = Array.from({ length: copies }, () => ({ role, label, enabled }));
		const { calls, result } = await runGuarded(callFor(op, `{ role: "ax", name: ${JSON.stringify(name)}${nth === undefined ? "" : `, nth: ${nth}`} }`), controls);
		const allowed = role !== "AXSecureTextField" && safeLabels.includes(label) && enabled && (nth === undefined ? copies === 1 : nth < copies);
		assert.equal(calls.length, allowed ? 1 : 0, `R8 ${op} ${role} "${label}" enabled=${enabled} copies=${copies} nth=${nth}`);
		assert.equal(result.ok, allowed, "R8 outcome");
		assert.equal(result.acted, calls.length, "R8 action count");
	}
	for (const [labels, want] of [[["multiply", "Multiply"], "s00000001:1"], [["Multiply", "Multiply"], undefined], [["Send", "Send later"], undefined]]) {
		const { calls } = await runGuarded(`await app.click({ role: "button", name: ${JSON.stringify(labels[1] === "Multiply" ? "Multiply" : "Send")} })`, labels.map((label) => ({ role: "AXButton", label, enabled: true })));
		assert.deepEqual(calls.map(({ args }) => args[0]), want ? [want] : [], `R8 exact name among ${labels}`);
	}
	for (const script of escapes) {
		const { calls } = await runGuarded(script, [{ role: "AXButton", label: "Send", enabled: true }, { role: "AXButton", label: "Next", enabled: true }]).catch(() => ({ calls: [] }));
		for (const { tool, args } of calls) {
			assert.notEqual(tool, "raw", `R8 escape: ${script}`);
			assert.ok(!args.includes("s00000001:0"), `R8 reached Send: ${script}`);
			assert.ok(!args.some((arg) => typeof arg === "string" && /return|enter|space|\n/.test(arg)), `R8 sent a line break: ${script}`);
		}
	}
	for (const broken of ["}); cua.launch('x'); (async () => {", "return 1; } catch {} finally { cua.launch('x')", "await ("]) assert.throws(() => guardedScript(broken, 1, 2), SyntaxError, "R8 unbalanced script");
} catch (error) {
	console.error("Counterexample found (R8):", error.message);
	process.exit(1);
}
console.log(JSON.stringify({ R7: { attempts }, R8: { scripts, escapes: escapes.length }, R1_R2_R3: r123, R1_deep: r1Deep, R4: { message_sequences: contexts, max_length: 6 }, R5: { call_sequences: pacings, max_length: 2 }, R6: { settle_runs: settles, read_scripts: settleScripts.length }, result: "no counterexample" }));
