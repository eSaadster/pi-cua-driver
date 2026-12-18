// Live comparison of the free Zen decision model (jev-1.13-free) with the local
// deterministic rules, on synthetic fixture labels only (no window content).
// Two decision types, as the extension uses them:
//   goal   - which approved, visible action advances a goal (cua_execute_goal)
//   rename - which visible control is the recorded one after a rename (smart replay)
// The deterministic rules are the ones the extension applies before any model:
//   goal: ordered mode (next unused action in allow order); rename: exact or
//   unique lexical match from shortlist(), else none.
// Reports correct / wrong / abstain and latency for each.
//
// Usage: npm run build && node scripts/verify/decisions.mjs [--repeat 5]
// Needs CUA_OPENCODE_API_KEY, OPENCODE_API_KEY, or SYSTEM_ONE_* pointing at OpenCode.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../../dist/src");
const { pickDecision } = await import(join(dist, "decision.js"));
const { labelOf, shortlist } = await import(join(dist, "decision-targets.js"));
const repeat = Number(parseArgs({ options: { repeat: { type: "string" } } }).values.repeat ?? 5);

const press = (role, title) => ({ action: "press", target: { role, title } });
const set = (role, title) => ({ action: "set_value", target: { role, title } });
const goalCases = [
	// allow is in the intended order; visible marks what is on screen; expect is the right next action.
	{ name: "form first step", goal: "Enter the fixture code, choose Blue, and advance to Fixture Review", allow: [set("AXTextField", "Fixture Code"), press("AXButton", "Continue to Options"), press("AXLink", "Choose Blue"), press("AXButton", "Open Review")], done: [], visible: [0, 1], expect: 0 },
	{ name: "form after code", goal: "Enter the fixture code, choose Blue, and advance to Fixture Review", allow: [set("AXTextField", "Fixture Code"), press("AXButton", "Continue to Options"), press("AXLink", "Choose Blue"), press("AXButton", "Open Review")], done: [0], visible: [1], expect: 1 },
	{ name: "colour branch", goal: "Choose Blue, then open the review", allow: [press("AXLink", "Choose Red"), press("AXLink", "Choose Blue"), press("AXButton", "Open Review")], done: [], visible: [0, 1], expect: 1 },
	{ name: "interstitial first", goal: "Close the welcome tip, then open Settings", allow: [press("AXButton", "Close welcome tip"), press("AXLink", "Settings")], done: [], visible: [0, 1], expect: 0 },
	{ name: "state-dependent path", goal: "Reach the billing page; if already signed in go straight to Billing", allow: [press("AXLink", "Billing"), press("AXButton", "Continue as guest")], done: [], visible: [0, 1], expect: 0 },
	{ name: "stage order", goal: "Start stage one, then stage two, and reach Fixture Verified", allow: [press("AXButton", "Start Stage One"), press("AXButton", "Start Stage Two")], done: [], visible: [0, 1], expect: 0 },
	{ name: "decoy tab", goal: "Open the General tab of Preferences", allow: [press("AXTab", "Advanced"), press("AXTab", "General")], done: [], visible: [0, 1], expect: 1 },
	{ name: "reverse allow order", goal: "Open Review only after choosing Green", allow: [press("AXButton", "Open Review"), press("AXLink", "Choose Green")], done: [], visible: [0, 1], expect: 1 },
];
const node = (role, title, label) => ({ role, title, label, index: 1, depth: 0, state: "" });
const renameCases = [
	{ name: "renamed", recorded: { role: "AXButton", title: "Search" }, visible: [node("AXButton", "Find"), node("AXButton", "Clear"), node("AXButton", "Settings")], expect: "Find" },
	{ name: "renamed with label", recorded: { role: "AXButton", title: "Save" }, visible: [node("AXButton", "Save changes"), node("AXButton", "Discard"), node("AXButton", "Help")], expect: "Save changes" },
	{ name: "related but wrong", recorded: { role: "AXButton", title: "Search" }, visible: [node("AXButton", "Search settings"), node("AXButton", "Clear search history")], expect: null },
	{ name: "absent", recorded: { role: "AXButton", title: "Export PDF" }, visible: [node("AXButton", "Print"), node("AXButton", "Share link")], expect: null },
	{ name: "moved field", recorded: { role: "AXTextField", label: "City" }, visible: [node("AXTextField", undefined, "City or town"), node("AXTextField", undefined, "Postcode")], expect: "City or town" },
];

function goalDeterministic(c) {
	const next = c.allow.findIndex((_, i) => !c.done.includes(i));
	return c.visible.includes(next) ? next : null;
}
async function goalJev(c) {
	const options = c.visible.map((i) => ({ id: `a${i}`, label: `${c.allow[i].action} ${labelOf(c.allow[i].target)}` }));
	const state = JSON.stringify({ goal: c.goal, completed: c.done.map((i) => ({ action: c.allow[i].action, target: labelOf(c.allow[i].target) })) });
	const choice = await pickDecision(state, "Which currently available, approved action advances the stated goal right now?", options);
	return choice ? Number(choice.slice(1)) : null;
}
function renameDeterministic(c) {
	const exact = c.visible.filter((n) => n.role === c.recorded.role && (n.title ?? n.label) === (c.recorded.title ?? c.recorded.label));
	if (exact.length === 1) return exact[0].title ?? exact[0].label;
	const ranked = shortlist(c.visible.map((n, i) => ({ ...n, index: i })), c.recorded, 16);
	return null && ranked; // the extension never retargets on lexical overlap alone without a model
}
async function renameJev(c) {
	const candidates = shortlist(c.visible.map((n, i) => ({ ...n, index: i })), c.recorded, 16);
	const choice = await pickDecision(`Recorded control: ${labelOf(c.recorded)}`, "Which option is the same control as the recorded control, including a rename? Do not choose a merely related control.",
		candidates.map((n, i) => ({ id: `c${i}`, label: labelOf(n) })));
	if (!choice) return null;
	const picked = candidates[Number(choice.slice(1))];
	return picked.title ?? picked.label;
}

const rows = [];
async function measure(kind, method, cases, fn) {
	for (const c of cases) {
		for (let r = 0; r < (method === "jev" ? repeat : 1); r++) {
			const t0 = performance.now();
			let got, error;
			try { got = await fn(c); } catch (e) { error = e.message; }
			const ms = performance.now() - t0;
			const outcome = error ? "error" : got === null ? (c.expect === null ? "correct" : "abstain") : got === c.expect ? "correct" : "wrong";
			rows.push({ kind, method, case: c.name, outcome, ms, error });
		}
	}
}
await measure("goal", "deterministic", goalCases, async (c) => goalDeterministic(c));
await measure("goal", "jev", goalCases, goalJev);
await measure("rename", "deterministic", renameCases, async (c) => renameDeterministic(c));
await measure("rename", "jev", renameCases, renameJev);

const q = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? +s[Math.max(0, Math.ceil(s.length * p) - 1)].toFixed(1) : null; };
const summary = {};
for (const row of rows) {
	const key = `${row.kind}/${row.method}`;
	const s = summary[key] ??= { n: 0, correct: 0, wrong: 0, abstain: 0, error: 0, ms: [] };
	s.n++; s[row.outcome]++; s.ms.push(row.ms);
}
for (const s of Object.values(summary)) { s.ms_p50 = q(s.ms, 0.5); s.ms_p95 = q(s.ms, 0.95); delete s.ms; }
const perCase = {};
for (const row of rows.filter((r) => r.method === "jev")) (perCase[`${row.kind}/${row.case}`] ??= []).push(row.outcome);
const errors = [...new Set(rows.filter((r) => r.error).map((r) => r.error))];
console.log(JSON.stringify({ model: "jev-1.13-free", repeat, summary, jev_per_case: perCase, errors }, null, 1));
