// Offline performance comparison of two builds of this extension on the
// benchmark's form and delayed goals, against a scripted driver over a real
// Unix socket. Reports driver RPCs, AX reads, Zen decisions and wall time.
// Zen is a local stub; --zen-ms adds a fixed delay to model a live decision.
// This measures the extension's request pattern, not GUI or model latency.
//
// Usage: node scripts/verify/perf.mjs --dist <dist dir> [--dist <dist dir>] [--runs 20] [--zen-ms 0,650] [--forms]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const { values } = parseArgs({ options: { dist: { type: "string", multiple: true }, runs: { type: "string" }, "zen-ms": { type: "string" }, child: { type: "string" }, fixture: { type: "string" }, ordered: { type: "boolean" }, forms: { type: "boolean" } } });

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

const formScenarios = ["named transition", "run_steps with expect", "run_steps plain", "batch", "single set_value"];

if (values.child && values.forms) await forms(values.child, values.fixture, Number(values.runs));
else if (values.child) await child(values.child, values.fixture, Number(values["zen-ms"]), Number(values.runs), !!values.ordered);
else if (values.forms) await formsParent();
else await parent();


async function formsParent() {
	const dists = (values.dist ?? []).map((d) => resolve(d));
	if (!dists.length) throw new Error("Pass --dist <dist dir> (for example dist).");
	const rows = [];
	for (const scenario of formScenarios) {
		for (const dist of dists) {
			const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), "--forms", "--child", dist, "--fixture", scenario, "--runs", values.runs ?? "10"], { stdio: ["ignore", "pipe", "inherit"] });
			let out = "";
			proc.stdout.on("data", (chunk) => { out += chunk; });
			await once(proc, "close");
			rows.push({ scenario, dist, ...JSON.parse(out.trim().split("\n").at(-1)) });
		}
	}
	console.log(JSON.stringify(rows, null, 1));
}

async function forms(dist, scenario, runs) {
	const dir = await mkdtemp("/tmp/pi-cua-perf-");
	const sock = join(dir, "d.sock");
	const cli = join(dir, "cua-driver");
	await writeFile(cli, `#!/bin/sh\nif [ "$1" = status ]; then echo 'running'; echo '  socket: ${sock}'; else echo '{}'; fi\n`, { mode: 0o700 });
	process.env.CUADRIVER_PATH = cli;
	const fields = ["First", "Last", "City"];
	let seq = 0, held = 0, rpcs = 0, written = {}, page = 0;
	const transition = ['- [6] AXButton "Continue"', '- [7] AXButton "Details"', '- [8] AXHeading "Review"'];
	const tree = () => scenario === "named transition" ? transition[page] : [...fields.map((name, i) => `- [${i + 3}] AXTextField "${name}" = "${written[i + 3] ?? ""}"`), '- [6] AXButton "Continue"'].join("\n");
	const state = () => ({ pid: 1, window_id: 2, snapshot_id: `s${(++seq).toString(16).padStart(8, "0")}`, ui_tree_revision: seq, tree_markdown: tree() });
	const hold = async (args, ms) => {
		if (args.post_action_wait === "none") return;
		held += ms;
		await new Promise((r) => setTimeout(r, ms));
	};
	const act = (tool, args) => {
		if (tool === "set_value") written[Number(String(args.element_token).split(":")[1])] = String(args.value);
		if (scenario === "named transition" && tool === "click") {
			if (page === 0 && args.element_token?.endsWith(":6")) page++;
			else if (page === 1 && args.role === "button" && args.name === "Details") page++;
		}
	};
	const server = createServer((socket) => {
		let chain = Promise.resolve();
		createInterface({ input: socket }).on("line", (line) => {
			chain = chain.then(async () => {
				const { name, args } = JSON.parse(line);
				if (!["set_agent_cursor_enabled", "get_config", "set_config"].includes(name)) rpcs++;
				let structured = { ok: true };
				if (name === "get_window_state") structured = state();
				else if (name === "run_steps") {
					for (const [i, step] of args.steps.entries()) {
						act(step.tool, step.args);
						await hold(step.args, i === args.steps.length - 1 ? 300 : 100);
					}
					structured = { ok: true, steps: args.steps.map(() => ({ ok: true })), ...(args.observe && { observation: { ok: true, state: state() } }) };
				} else if (name === "click" || name === "set_value") {
					act(name, args);
					await hold(args, 300);
				}
				socket.write(JSON.stringify({ ok: true, result: { content: [{ type: "text", text: structured.tree_markdown ?? "OK" }], structuredContent: structured } }) + "\n");
			});
		});
	});
	server.listen(sock);
	await once(server, "listening");
	const extension = (await import(pathToFileURL(join(dist, "extensions/cua-driver.js")).href)).default;
	const tools = new Map();
	extension({ registerTool: (t) => tools.set(t.name, t), registerCommand() {}, on() {} });
	let updates = 0;
	const run = (name, params) => tools.get(name).execute("perf", params, undefined, () => { updates++; }, {});
	const target = { pid: 1, window_id: 2 };
	const samples = [];
	let passed = 0;
	for (let i = 0; i < runs; i++) {
		written = {};
		page = 0;
		await run("cua_get_window_state", target);
		const before = { held, rpcs, updates };
		const t0 = performance.now();
		let result;
		if (scenario === "named transition") {
			result = await run("cua_run_steps", { ...target, steps: [
				{ tool: "click", args: { element_index: 6 } },
				{ tool: "click", args: { role: "button", name: "Details" }, expect: [{ name: "Review" }] },
			] });
		} else if (scenario === "single set_value") {
			result = await run("cua_set_value", { ...target, element_index: 3, value: "a" });
		} else if (scenario === "batch") {
			result = await run("cua_batch", { ...target, actions: [...fields.map((_, f) => ({ tool: "cua_set_value", args: { element_index: f + 3, value: "v" + f } })), { tool: "cua_click", args: { element_index: 6 } }] });
		} else {
			const click = { tool: "click", args: { element_index: 6 }, ...(scenario === "run_steps with expect" && { expect: [{ role: "button", name: "Continue" }] }) };
			result = await run("cua_run_steps", { ...target, steps: [...fields.map((_, f) => ({ tool: "set_value", args: { element_index: f + 3, value: "v" + f } })), click] });
		}
		const ms = performance.now() - t0;
		const expected = scenario === "named transition" ? 0 : scenario === "single set_value" ? 1 : fields.length;
		if (!result.isError && Object.keys(written).length === expected && (scenario !== "named transition" || page === 2)) passed++;
		samples.push({ ms, held: held - before.held, rpcs: rpcs - before.rpcs, updates: updates - before.updates });
	}
	const q = (k) => { const v = samples.map((s) => s[k]).sort((a, b) => a - b); return +v[Math.max(0, Math.ceil(v.length * 0.5) - 1)].toFixed(1); };
	console.log(JSON.stringify({ runs, passed, wall_ms_p50: q("ms"), driver_wait_ms_p50: q("held"), rpcs: q("rpcs"), progress_updates: q("updates") }));
	server.close();
	await rm(dir, { recursive: true, force: true });
	process.exit(0);
}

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
	const server = createServer((socket) => createInterface({ input: socket }).on("line", async (line) => {
		const { name, args } = JSON.parse(line);
		const setup = ["set_agent_cursor_enabled", "get_config", "set_config"].includes(name);
		if (!setup) rpcs++;
		let structured = { ok: true };
		if (name === "get_window_state") { reads++; structured = state(); }
		else if (name === "run_steps") {
			observes++;
			const step = args.steps[0];
			act(step.tool, step.args);
			// Simulate driver-side readiness, not the latency of real AX polling.
			const hint = step.expect?.[0];
			if (hint && readyAt > Date.now()) await new Promise((resolve) => setTimeout(resolve, Math.min(hint.timeout_ms, readyAt - Date.now() + 1)));
			const ok = !hint || tree().toLowerCase().includes(('AX' + hint.role + ' "' + hint.name + '"').toLowerCase());
			structured = { ok, steps: [ok ? { ok } : { ok, phase: "expect" }], observation: { ok: true, state: state() } };
		}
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
	let updates = 0;
	for (let i = 0; i < runs; i++) {
		screen = 0; field = ""; readyAt = 0;
		const before = { rpcs, reads, observes, zenCalls, updates };
		const t0 = performance.now();
		const result = await goal.execute("perf", { pid: 1, window_id: 2, goal: "Reach the fixture end", allow: fixture.allow, done: fixture.done, ...(ordered && { ordered: true }) }, undefined, () => { updates++; }, {});
		const ms = performance.now() - t0;
		if (result.details.status === "done") passed++;
		samples.push({ ms, rpcs: rpcs - before.rpcs, reads: reads - before.reads, observes: observes - before.observes, zen: zenCalls - before.zenCalls, updates: updates - before.updates });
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
	console.log(JSON.stringify({ runs, passed, wall_ms_p50: q("ms", 0.5), wall_ms_p95: q("ms", 0.95), rpcs: q("rpcs", 0.5), ax_reads: q("reads", 0.5) + q("observes", 0.5), zen_calls: q("zen", 0.5), progress_updates: q("updates", 0.5), stages_ms_p50: stages }));
	server.close();
	await rm(dir, { recursive: true, force: true });
	process.exit(0);
}
