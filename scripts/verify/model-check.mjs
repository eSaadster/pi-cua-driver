// Bounded explicit-state model check of the safety rules, run against the
// compiled implementation (dist/src). Every event sequence up to DEPTH is
// explored; each step is compared with an independent reference model.
//
//   R1 No blind repeat: an input after an unverified input is allowed iff a
//      confirming read happened in between (on-Space read; or off-Space: two
//      identical reads, the last >= 250 ms after the input).
//   R2 No silent remap: an index maps to a token only for the live snapshot,
//      only if that read returned the index, and only if a caller-named
//      snapshot_id is the live one.
//   R3 Diff reads keep unchanged rows, drop removed rows, and keep only named
//      rows after a reindex.
//   R4 Context compaction keeps exactly the newest tree live, at most one
//      labelled evidence tree (only after a recovery read), names every
//      superseded snapshot, and is idempotent.
//
// Usage: npm run build && node scripts/verify/model-check.mjs [depth]
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../dist/src");
const windows = await import(join(root, "windows.js"));
const { compactContext } = await import(join(root, "context.js"));
const DEPTH = Number(process.argv[2] ?? 7);
const pid = 1, win = 2;

let now = 0;
Date.now = () => now;

// ---------------------------------------------------------------- R1 + R2 + R3
const trees = ["A", "B"];
const indexSets = [[1, 2], [2, 3]];
const events = [
	...trees.flatMap((tree) => indexSets.flatMap((indices) => [true, false].map((onSpace) => ({ kind: "read", tree, indices, onSpace })))),
	{ kind: "diff", add: 3, remove: 1, reindex: false },
	{ kind: "diff", add: 4, remove: undefined, reindex: true },
	{ kind: "tick" },
	{ kind: "input", verified: true },
	{ kind: "input", verified: false },
	{ kind: "act", index: 1, named: false },
	{ kind: "act", index: 3, named: true },
];

let states = 0;
function freshModel() {
	return { pending: undefined, offSpace: false, live: undefined, liveIndices: new Set(), seq: 0, superseded: [] };
}

function apply(model, event) {
	switch (event.kind) {
		case "tick": now += 300; return;
		case "read": {
			const id = `s${(++model.seq).toString(16).padStart(8, "0")}`;
			const details = { snapshot_id: id, tree_markdown: event.indices.map((i) => `- [${i}] AXButton "${event.tree}${i}"`).join("\n"),
				on_current_space: event.onSpace, ...(!event.onSpace && { off_space_staleness: "other Space" }) };
			windows.recordRead(pid, win, { content: [], details }, {});
			// Reference model.
			if (model.live) model.superseded.push(model.live);
			model.live = id;
			model.liveIndices = new Set(event.indices);
			model.offSpace = !event.onSpace;
			const p = model.pending;
			if (p) {
				if (!p.offSpace && event.onSpace) model.pending = undefined;
				else {
					p.offSpace = true;
					const stable = p.reads > 0 && details.tree_markdown === p.lastTree;
					if (stable && now - p.at >= 250) model.pending = undefined;
					else { p.reads++; p.lastTree = details.tree_markdown; }
				}
			}
			return;
		}
		case "diff": {
			if (!model.live) return;
			const id = `s${(++model.seq).toString(16).padStart(8, "0")}`;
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
			const p = model.pending;
			if (p) {
				// A diff is a read: same rule, its text is the tree.
				if (!p.offSpace && !model.offSpace) model.pending = undefined;
				else {
					p.offSpace = true;
					const stable = p.reads > 0 && details.tree_markdown === p.lastTree;
					if (stable && now - p.at >= 250) model.pending = undefined;
					else { p.reads++; p.lastTree = details.tree_markdown; }
				}
			}
			return;
		}
		case "input": {
			const blocked = windows.reconcileBlock(pid);
			// R1: blocked exactly when the reference model has an unreconciled input.
			assert.equal(!!blocked, !!model.pending, `R1 gate mismatch: impl ${!!blocked}, model ${!!model.pending}`);
			if (blocked) return;
			if (!event.verified) {
				const offSpace = windows.knownOffSpace(pid);
				assert.equal(offSpace, model.offSpace, "R1 off-Space tracking mismatch");
				windows.markUnverified(pid, "type_text", offSpace);
				model.pending = { at: now, offSpace, reads: 0, lastTree: undefined };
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

function explore(prefix) {
	windows.clearSnapshots();
	now = 1_000;
	const model = freshModel();
	for (const event of prefix) apply(model, event);
	states++;
	if (prefix.length === DEPTH) return;
	for (const event of events) explore([...prefix, event]);
}

const started = performance.now();
try {
	explore([]);
} catch (error) {
	console.error("Counterexample found:", error.message);
	process.exit(1);
}
const r123 = { sequences: states, depth: DEPTH, events: events.length, ms: Math.round(performance.now() - started) };

// ---------------------------------------------------------------- R4
const kinds = ["read", "queried", "recovery", "noise"];
let contexts = 0;
function message(kind, i) {
	const id = `s${i.toString(16).padStart(8, "0")}`;
	if (kind === "noise") return { role: "toolResult", toolName: "bash", toolCallId: `c${i}`, timestamp: i, isError: false, content: [{ type: "text", text: "x" }], details: {} };
	const details = { pid, window_id: win, snapshot_id: id, tree_markdown: `[${i}] AXButton "T${i}"`,
		ax_role: kind === "recovery" ? "recovery" : "live", ...(kind === "queried" && { query: "q" }) };
	return { role: "toolResult", toolName: kind === "recovery" ? "cua_batch" : "cua_get_window_state", toolCallId: `c${i}`, timestamp: i,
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
console.log(JSON.stringify({ R1_R2_R3: r123, R4: { message_sequences: contexts, max_length: 6 }, result: "no counterexample" }));
