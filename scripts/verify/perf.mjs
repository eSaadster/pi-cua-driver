// Offline performance comparison of two builds of this extension on the
// benchmark's form and delayed goals, against a scripted driver over a real
// Unix socket. Reports driver RPCs, AX reads, Zen decisions and wall time.
// Zen is a local stub; --zen-ms adds a fixed delay to model a live decision.
// This measures the extension's request pattern, not GUI or model latency.
//
// Usage: node scripts/verify/perf.mjs --dist <dist dir> [--dist <dist dir>] [--runs 20] [--zen-ms 0,650]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const { values } = parseArgs({ options: { dist: { type: "string", multiple: true }, runs: { type: "string" }, "zen-ms": { type: "string" }, child: { type: "string" }, fixture: { type: "string" }, ordered: { type: "boolean" } } });

const fixtures = {
	form: {
		allow: [
			{ action: "set_value", target: { role: "AXTextField", title: "Fixture Code" }, value: "neon-code" },
			{ action: "press", target: { role: "AXButton", title: "Continue to Options" } },
			{ action: "press", target: { role: "AXLink", title: "Choose Blue" } },
			{ action: "press", target: { role: "AXButton", title: "Open Review" } },
		],
		done: { target: { role: "AXHeading", title: "Fixture Review" } },
		screens: ['- [3] AXTextField "Fixture Code" = ""\n- [4] AXButton "Continue to Options"', null, '- [7] AXLink "Choose Blue"', '- [9] AXButton "Open Review"', '- [12] AXHeading "Fixture Review"'],
		delayMs: 0,
	},
	delayed: {
		allow: [{ action: "press", target: { role: "AXButton", title: "Start Stage One" } }, { action: "press", target: { role: "AXButton", title: "Start Stage Two" } }],
		done: { target: { role: "AXHeading", title: "Fixture Verified" } },
		screens: ['- [3] AXButton "Start Stage One"', '- [5] AXButton "Start Stage Two"', '- [8] AXHeading "Fixture Verified"'],
		delayMs: 180,
	},
};

if (values.child) await child(values.child, values.fixture, Number(values["zen-ms"]), Number(values.runs), !!values.ordered);
else await parent();

async function parent() {
	const dists = (values.dist ?? []).map((d) => resolve(d));
	if (!dists.length) throw new Error("Pass --dist <dist dir> (for example dist).");
	const runs = values.runs ?? "20";
	const rows = [];
	for (const zen of (values["zen-ms"] ?? "0,650").split(",")) {
		for (const fixture of Object.keys(fixtures)) {
			for (const dist of dists) {
				for (const ordered of [false, true]) {
					const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", dist, "--fixture", fixture, "--zen-ms", zen, "--runs", runs, ...(ordered ? ["--ordered"] : [])], { stdio: ["ignore", "pipe", "inherit"] });
					let out = "";
					proc.stdout.on("data", (chunk) => { out += chunk; });
					await once(proc, "close");
					rows.push({ zen_ms: Number(zen), fixture, dist, ordered, ...JSON.parse(out.trim().split("\n").at(-1)) });
				}
			}
		}
	}
	console.log(JSON.stringify(rows, null, 1));
}

async function child(dist, fixtureName, zenMs, runs, ordered) {
	const fixture = fixtures[fixtureName];
	const dir = await mkdtemp("/tmp/pi-cua-perf-");
	const sock = join(dir, "d.sock");
	const cli = join(dir, "cua-driver");
	await writeFile(cli, `#!/bin/sh\nif [ "$1" = status ]; then echo 'running'; echo '  socket: ${sock}'; else echo '{}'; fi\n`, { mode: 0o700 });
	process.env.CUADRIVER_PATH = cli;
	process.env.CUA_OPENCODE_API_KEY = "perf-stub";
	let screen = 0, field = "", seq = 0, readyAt = 0, rpcs = 0, reads = 0, observes = 0;
	const tree = () => {
		const s = fixture.screens[screen] ?? fixture.screens[screen - 1];
		if (Date.now() < readyAt) return '- [20] AXGroup "Loading"';
		return s.replace('"Fixture Code" = ""', `"Fixture Code" = "${field}"`);
	};
	const state = () => ({ pid: 1, window_id: 2, snapshot_id: `s${(++seq).toString(16).padStart(8, "0")}`, ui_tree_revision: seq, tree_markdown: tree() });
	const act = (tool, args) => {
		if (tool === "set_value") { field = String(args.value); return; }
		screen += screen === 0 && fixtureName === "form" ? 2 : 1;
		if (fixture.delayMs) readyAt = Date.now() + fixture.delayMs;
	};
	const server = createServer((socket) => createInterface({ input: socket }).on("line", (line) => {
		const { name, args } = JSON.parse(line);
		const setup = ["set_agent_cursor_enabled", "get_config", "set_config"].includes(name);
		if (!setup) rpcs++;
		let structured = { ok: true };
		if (name === "get_window_state") { reads++; structured = state(); }
		else if (name === "run_steps") { observes++; act(args.steps[0].tool, args.steps[0].args); structured = { ok: true, steps: [{ ok: true }], observation: { ok: true, state: state() } }; }
		else if (name === "click" || name === "set_value") act(name, args);
		socket.write(JSON.stringify({ ok: true, result: { content: [{ type: "text", text: structured.tree_markdown ?? "OK" }], structuredContent: structured } }) + "\n");
	}));
	server.listen(sock);
	await once(server, "listening");
	let zenCalls = 0;
	globalThis.fetch = async (_url, init) => {
		zenCalls++;
		const body = JSON.parse(init.body);
		const ids = Object.keys(body.questions.pick.criteria).filter((id) => id !== "none").sort();
		if (zenMs) await new Promise((r) => setTimeout(r, zenMs));
		return new Response(JSON.stringify({ model: body.model, usage: { cost: 0, opencode: { billing_source: "free" } },
			answers: { pick: { type: "choice", choice: ids[0], confidence: 1, probabilities: Object.fromEntries([...ids, "none"].map((id) => [id, +(id === ids[0])])) } } }));
	};
	const extension = (await import(pathToFileURL(join(dist, "extensions/cua-driver.js")).href)).default;
	const tools = new Map();
	extension({ registerTool: (t) => tools.set(t.name, t), registerCommand() {}, on() {} });
	const goal = tools.get("cua_execute_goal");
	const samples = [];
	const stageSamples = new Map();
	let passed = 0;
	for (let i = 0; i < runs; i++) {
		screen = 0; field = ""; readyAt = 0;
		const before = { rpcs, reads, observes, zenCalls };
		const t0 = performance.now();
		const result = await goal.execute("perf", { pid: 1, window_id: 2, goal: "Reach the fixture end", allow: fixture.allow, done: fixture.done, ...(ordered && { ordered: true }) }, undefined, undefined, {});
		const ms = performance.now() - t0;
		if (result.details.status === "done") passed++;
		samples.push({ ms, rpcs: rpcs - before.rpcs, reads: reads - before.reads, observes: observes - before.observes, zen: zenCalls - before.zenCalls });
		// Per-stage timings surfaced by the extension (rpc, parse, compact, decision, settle...).
		const stages = result.details?.timings_ms?.stages ?? {};
		for (const [stage, sample] of Object.entries(stages)) {
			if (!stageSamples.has(stage)) stageSamples.set(stage, []);
			stageSamples.get(stage).push(sample.ms);
		}
	}
	const q = (k, p) => { const v = samples.map((s) => s[k]).sort((a, b) => a - b); return +v[Math.max(0, Math.ceil(v.length * p) - 1)].toFixed(1); };
	const stages = Object.fromEntries([...stageSamples].sort(([a], [b]) => a.localeCompare(b)).map(([stage, values]) => {
		values.sort((a, b) => a - b);
		return [stage, +values[Math.max(0, Math.ceil(values.length * 0.5) - 1)].toFixed(2)];
	}));
	console.log(JSON.stringify({ runs, passed, wall_ms_p50: q("ms", 0.5), wall_ms_p95: q("ms", 0.95), rpcs: q("rpcs", 0.5), ax_reads: q("reads", 0.5) + q("observes", 0.5), zen_calls: q("zen", 0.5), stages_ms_p50: stages }));
	server.close();
	await rm(dir, { recursive: true, force: true });
	process.exit(0);
}
