import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, beforeEach, test } from "node:test";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import extension from "../extensions/cua-driver.js";
import { callTool, getDaemonStatus, resetCliProbes, waitForDaemon, type CuaResult } from "../src/client.js";
import * as slack from "./fixtures/slack-dm-0.76.7.js";
import { closeDaemonConnection } from "../src/daemon.js";
import { clearSnapshots } from "../src/windows.js";
import { beginVisual, guardDelivery, setIdleProbe, userIdle } from "../src/escalate.js";

const dir = await mkdtemp("/tmp/pi-cua-test-");
const path = join(dir, "driver.sock");
const cli = join(dir, "cua-driver");
interface TestTool {
	name: string;
	parameters: TSchema;
	execute(id: string, args: object, signal: AbortSignal | undefined, update: ((partial: CuaResult) => void) | undefined, ctx: object): Promise<CuaResult>;
}
const tools = new Map<string, TestTool>();
type Handler = (event: object, ctx: object) => Promise<{ block?: boolean; reason?: string } | void> | void;
const handlers = new Map<string, Handler[]>();
const commands = new Map<string, (args: string, ctx: object) => Promise<void>>();
const originalHome = process.env.HOME;
const tree = '- [4] AXButton "Go" [id=go actions=[press]]\n- [5] AXTextField "Café" (Search) [actions=[press]]';
let currentTree = tree;
let currentPid = 100;
let currentWindow = 200;
let recordingDir: string | undefined;
let config: Record<string, unknown> = {};
let cursorReply: (args: Record<string, unknown>) => unknown = () => undefined;
const setupRequests: Array<{ name: string; args: Record<string, unknown> }> = [];
const requests: Array<{ method: string; name: string; args: Record<string, unknown> }> = [];
let connections = 0;
let failAt = 0;
let afterAction: (name: string) => void = () => {};
let tokenSnapshots = false;
let mockScreenshots = false;
let mockPng = "AA==";
let beforeRead = () => {};
let holdRead: Promise<void> | undefined;
let failedFusedStep = false;
let staleFusedReply = false;
let lostFusedReply = false;
// Per-test overrides of a tool's structuredContent, and extra read metadata.
let replies: Record<string, (args: Record<string, unknown>) => unknown> = {};
let snapshotExtra: Record<string, unknown> = {};
let lostRunSteps = false;
let replyDelay: Record<string, number> = {};
function snapshot() {
	return { tree_markdown: currentTree, ...snapshotExtra, ...(tokenSnapshots && {
		pid: currentPid, window_id: currentWindow, snapshot_id: `s${requests.length.toString(16).padStart(8, "0")}`, ui_tree_revision: requests.length,
	}) };
}
const originalFetch = globalThis.fetch;
const zen: Array<{ model: string; state: string; questions: { pick: { criteria: Record<string, null> } }; auth?: string | null; redirect?: unknown }> = [];
let zenReply: (body: { state: string; questions: { pick: { criteria: Record<string, null> } } }) => unknown = () => { throw new Error("Unexpected Zen request") };
const server = createServer((socket) => {
	connections++;
	createInterface({ input: socket }).on("line", async (line) => {
		const request = JSON.parse(line);
		const setup = ["set_agent_cursor_enabled", "get_config", "set_config"].includes(request.name);
		if (setup) setupRequests.push(request);
		else requests.push(request);
		if (request.name === "set_agent_cursor_enabled") {
			const reply = cursorReply(request.args);
			if (reply) return socket.write(JSON.stringify(reply) + "\n");
		}
		if (request.name === "lost_reply" || (request.name === "run_steps" && lostRunSteps)) return socket.destroy();
		if (request.name === "timeout") return;
		if (request.name === "driver_error" || request.args.window_id === 404) {
			return socket.write('{"ok":false,"error":"bad request"}\n');
		}
		const failed = !setup && requests.length === failAt;
		if (!setup && ["click", "set_value"].includes(request.name)) afterAction(request.name);
		if (request.name === "run_steps" && !failedFusedStep) {
			afterAction(request.args.steps[0].tool);
			if (lostFusedReply) {
				return socket.write('{"ok":true,"result":', () => socket.destroy());
			}
		}
		if (request.name === "get_window_state") beforeRead();
		if (request.name === "get_window_state" && holdRead) await holdRead;
		if (replyDelay[request.name]) await new Promise((resolve) => setTimeout(resolve, replyDelay[request.name]));
		if (request.name === "start_recording") recordingDir = request.args.output_dir;
		if (request.name === "stop_recording") recordingDir = undefined;
		const windows = [{ pid: currentPid, window_id: currentWindow, title: "Form" }];
		const responses: Record<string, unknown> = {
			get_config: config,
			get_recording_state: { enabled: !!recordingDir, output_dir: recordingDir },
			list_apps: { apps: [{ bundle_id: "test.app", pid: currentPid }, { bundle_id: "not.running", pid: 0 }] },
			launch_app: { pid: currentPid, windows: request.args.name === "Cold" ? [] : [{ window_id: 2, title: "", z_index: 99 }, ...windows] },
			list_windows: { windows },
			get_window_state: snapshot(),
			run_steps: failedFusedStep ? { ok: false, steps: [{ ok: false, message: "fused step failed" }] }
				: staleFusedReply ? { error: "AX snapshot changed before dispatch", code: "stale_before_dispatch", dispatched: false }
				: { ok: true, steps: [{ ok: true }], observation: { ok: true, state: snapshot() } },
		};
		const ax = request.name === "get_window_state";
		const result = {
			isError: failed || (staleFusedReply && request.name === "run_steps"),
			content: [
				{ type: "text", text: failed ? "AX write failed" : staleFusedReply && request.name === "run_steps" ? "AX snapshot changed before dispatch" : ax ? currentTree : "OK" },
				...(ax && mockScreenshots && request.args.include_screenshot !== false ? [{ type: "image", mimeType: "image/png", data: mockPng }] : []),
			],
			structuredContent: replies[request.name]?.(request.args) ?? responses[request.name] ?? { name: request.name },
		};
		const response = Buffer.from(JSON.stringify({ ok: true, result }) + "\n");
		// Split a UTF-8 character across reads, including a separate frame terminator.
		const split = ax && response.includes("é") ? response.indexOf("é") + 1 : 10;
		socket.write(response.subarray(0, split));
		setImmediate(() => socket.write(response.subarray(split)));
	});
});

before(async () => {
	process.env.HOME = dir;
	for (const key of ["CUA_OPENCODE_API_KEY", "OPENCODE_API_KEY", "SYSTEM_ONE_API_KEY", "SYSTEM_ONE_BASE_URL"]) delete process.env[key];
	globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
		assert.equal(String(url), "https://opencode.ai/inference/systemone/v1/systemone");
		const body = JSON.parse(String(init.body));
		zen.push({ ...body, auth: new Headers(init.headers).get("Authorization"), redirect: init.redirect });
		return new Response(JSON.stringify({ model: body.model, ...zenReply(body) as object }), { status: 200 });
	}) as typeof fetch;
	process.env.CUADRIVER_PATH = cli;
	await writeFile(cli, `#!/bin/sh
if [ "$1" = status ]; then
  echo 'Cua Driver daemon is running'
  echo '  socket: ${path}'
elif [ "$1" = call ] && [ "$2" = --help ]; then
  if [ -f '${dir}/modern' ]; then echo 'Options: --screenshot-out-file <path> --socket <string> --text'; else echo 'Options: --raw --compact'; fi
elif [ "$1" = call ] && [ "$2" = get_config ]; then
  if [ -f '${dir}/modern' ]; then echo '{"get_window_state":{"include_screenshot":true}}'; else echo '{}'; fi
else
  echo "$@" >> '${dir}/calls'
  if [ -f '${dir}/modern' ] && [ "$2" = get_window_state ]; then
    echo '{"pid":100,"window_id":200,"snapshot_id":"s00000abc","tree_markdown":"- [4] AXButton (Go) [actions=[press]]","screenshot_png_b64":"AA==","screenshot_width":1}'
  else
    echo '{"fallback":true}'
  fi
fi
`, { mode: 0o700 });
	await writeFile(join(dir, "calls"), "");
	server.listen(path);
	await once(server, "listening");
	extension({
		registerTool(tool: TestTool) { tools.set(tool.name, tool); },
		registerCommand(name: string, command: { handler: (args: string, ctx: object) => Promise<void> }) {
			commands.set(name, command.handler);
		},
		on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
	} as unknown as ExtensionAPI);
});

beforeEach(() => {
	process.env.PI_CUA_FOREGROUND = process.env.SUITE_FOREGROUND ?? "never";
	const suiteIdle = process.env.SUITE_IDLE_MS;
	setIdleProbe(suiteIdle ? async () => Number(suiteIdle) : undefined);
	requests.length = 0;
	setupRequests.length = 0;
	currentPid = 100;
	currentWindow = 200;
	currentTree = tree;
	config = {};
	cursorReply = () => undefined;
	failAt = 0;
	afterAction = () => {};
	beforeRead = () => {};
	holdRead = undefined;
	tokenSnapshots = false;
	mockScreenshots = false;
	mockPng = "AA==";
	failedFusedStep = false;
	staleFusedReply = false;
	lostFusedReply = false;
	lostRunSteps = false;
	replyDelay = {};
	replies = {};
	snapshotExtra = {};
	clearSnapshots();
	zen.length = 0;
	zenReply = () => { throw new Error("Unexpected Zen request") };
	for (const key of ["CUA_OPENCODE_API_KEY", "OPENCODE_API_KEY", "SYSTEM_ONE_API_KEY", "SYSTEM_ONE_BASE_URL"]) delete process.env[key];
});

after(async () => {
	process.env.HOME = originalHome;
	globalThis.fetch = originalFetch;
	closeDaemonConnection();
	server.close();
	await rm(dir, { recursive: true, force: true });
});

function execute(name: string, args: object, ctx = {}, signal?: AbortSignal): Promise<CuaResult> {
	const tool = tools.get(name)!;
	assert.ok(Value.Check(tool.parameters, args));
	return tool.execute("test", args, signal, undefined, ctx);
}

const target = { pid: 100, window_id: 200 };
const batch = {
	...target,
	actions: [
		{ tool: "cua_click", args: { element_index: 4 } },
		{ tool: "cua_set_value", args: { element_index: 5, value: "hello" } },
		{ tool: "cua_press_key", args: { key: "return" } },
	],
};

test("batch shares a warm socket and dispatches ordered actions with matching schemas", async () => {
	assert.deepEqual(await getDaemonStatus(), { running: true, socketPath: path });
	const result = await execute("cua_batch", batch);
	const { timings_ms, ...batchDetails } = result.details as Record<string, unknown> & { timings_ms?: { stages?: Record<string, { count?: number }> } };
	assert.deepEqual(batchDetails, { completed: 3 });
	// Per-stage timings ride along without changing the batch contract.
	assert.equal(timings_ms?.stages?.rpc?.count, 3);
	assert.ok(Object.keys(timings_ms?.stages ?? {}).some((stage) => stage.startsWith("rpc.")));
	assert.equal(connections, 1);
	assert.deepEqual(setupRequests.map(({ name, args }) => [name, args]), [
		["set_agent_cursor_enabled", { enabled: false, cursor_id: "default" }], ["get_config", {}],
	]);
	assert.deepEqual(requests, [
		{ method: "call", name: "click", args: { ...target, element_index: 4 } },
		{ method: "call", name: "set_value", args: { ...target, element_index: 5, value: "hello", post_action_wait: "none" } },
		{ method: "call", name: "press_key", args: { pid: 100, key: "return" } },
	]);
});

test("startup stops probing on readiness and concurrent status probes share one process", async () => {
	const status = getDaemonStatus();
	assert.equal(getDaemonStatus(), status);
	await status;
	let calls = 0;
	assert.equal(await waitForDaemon(async () => ({ running: ++calls === 2 })), true);
	assert.equal(calls, 2);
});

test("parallel calls reuse four exclusive sockets without crossing replies or retaining overflow", async () => {
	closeDaemonConnection();
	const start = connections;
	replyDelay.slow = 15;
	const burst = async (names: string[]) => {
		const results = await Promise.all(names.map((name) => callTool(name, {})));
		assert.deepEqual(results.map(({ details }) => details.name), names);
	};
	await burst(["slow", "two", "three", "four", "five"]);
	await burst(["slow", "two", "three", "four"]);
	assert.equal(connections - start, 5);
	assert.equal(setupRequests.length, 10);
	await burst(["slow", "two", "three", "four", "five"]);
	assert.equal(connections - start, 6);
	closeDaemonConnection();
});

test("a reply arriving after shutdown cannot repopulate the pool", async () => {
	closeDaemonConnection();
	beforeRead = closeDaemonConnection;
	const start = connections;
	await callTool("get_window_state", target);
	await callTool("one", {});
	assert.equal(connections - start, 2);
});

test("a failed step stops the batch and returns a fresh AX-only tree", async () => {
	failAt = 2;
	const result = await execute("cua_batch", batch);
	assert.equal(result.isError, true);
	assert.equal(result.details.failed_step, 2);
	assert.equal(result.details.completed, 1);
	assert.equal(result.details.tree_markdown, '[4] AXButton "Go" id=go\n[5] AXTextField "Café" (Search)');
	assert.match(JSON.stringify(result.content), /AX write failed.*Café/);
	assert.deepEqual(requests.map((r) => r.name), ["click", "set_value", "get_window_state"]);
	assert.deepEqual(requests[2].args, { ...target, capture_mode: "ax" });
});

test("a failed AX refresh preserves the original action error", async () => {
	const result = await execute("cua_batch", { ...batch, window_id: 404 });
	assert.equal(result.details.failed_step, 1);
	assert.equal(result.details.error, "bad request");
	assert.match(String(result.details.snapshot_error), /AX tree unavailable/);
	assert.deepEqual(requests.map((r) => r.name), ["click", "get_window_state"]);
});

test("rejects nested batches, negative delays and invalid action arguments", async () => {
	const schema = tools.get("cua_batch")!.parameters;
	assert.equal(Value.Check(schema, { actions: [{ tool: "cua_batch", args: {} }] }), false);
	assert.equal(Value.Check(schema, { ...batch, delay_ms: -1 }), false);
	const result = await execute("cua_batch", { ...target, actions: [{ tool: "cua_set_value", args: { element_index: 1 } }] });
	assert.match(String(result.details.error), /value/);
	assert.equal(result.details.dispatched, false);
	// A client-side validation error runs nothing and must not rotate the live snapshot.
	assert.deepEqual(requests.map((r) => r.name), []);
});

test("respects nested Pi policy errors and cancellation during the inter-step delay", async () => {
	const result = await execute("cua_batch", batch, {
		executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "blocked" }] } }),
	});
	assert.equal(result.details.error, "blocked");
	const controller = new AbortController();
	let count = 0;
	await assert.rejects(execute("cua_batch", { ...batch, delay_ms: 1000 }, {
		executeTool: async () => {
			count++;
			setImmediate(() => controller.abort());
			return { isError: false, result: { content: [] } };
		},
	}, controller.signal), { name: "AbortError" });
	assert.equal(count, 1);
});

test("socket setup clears only supported delays, once per fresh connection", async () => {
	closeDaemonConnection();
	config = { post_action_delay: 100, action_delay_ms: 20, post_action_delay_ms: 0, capture_mode: "som" };
	await callTool("one", {});
	await callTool("two", {});
	assert.deepEqual(setupRequests.map(({ name, args }) => [name, args]), [
		["set_agent_cursor_enabled", { enabled: false, cursor_id: "default" }], ["get_config", {}],
		["set_config", { post_action_delay: 0, action_delay_ms: 0 }],
	]);
});

test("a rejected legacy cursor toggle gets one fallback per connection", async () => {
	const envelopeError = { ok: false, error: "unknown argument cursor_id" };
	const toolError = { ok: true, result: { isError: true, content: [{ type: "text", text: "unknown argument cursor_id" }] } };
	for (const [reply, acceptFallback] of [[envelopeError, false], [toolError, true]] as const) {
		closeDaemonConnection();
		setupRequests.length = 0;
		cursorReply = (args) => args.cursor_id !== undefined || !acceptFallback ? reply : undefined;
		assert.equal((await callTool("one", {})).details.name, "one");
		assert.equal((await callTool("two", {})).details.name, "two");
		assert.deepEqual(setupRequests.map(({ name, args }) => [name, args]), [
			["set_agent_cursor_enabled", { enabled: false, cursor_id: "default" }],
			["set_agent_cursor_enabled", { enabled: false }], ["get_config", {}],
		]);
	}
});

test("typing leaves the driver's key delay unset unless the caller asks for one", async () => {
	await execute("cua_type_text", { pid: 100, text: "hello" });
	await execute("cua_type_text_chars", { pid: 100, text: "hello" });
	await execute("cua_type_text_chars", { pid: 100, text: "hello", delay_ms: 0 });
	await execute("cua_type_text", { pid: 100, text: "hello", delay_ms: 30 });
	assert.deepEqual(requests.map(({ name, args }) => [name, args]), [
		["type_text", { pid: 100, text: "hello" }],
		["type_text", { pid: 100, text: "hello" }],
		["type_text", { pid: 100, text: "hello", delay_ms: 0 }],
		["type_text", { pid: 100, text: "hello", delay_ms: 30 }],
	]);
});

test("launch chooses a titled window over overlays, combines AX and retries a cold window list", async () => {
	const result = await execute("cua_launch_app", { name: "Test" });
	assert.equal(result.details.window_id, 200);
	assert.equal(result.details.pid, 100);
	assert.match(String(result.details.tree_markdown), /Café/);
	assert.deepEqual(requests.map((r) => r.name), ["launch_app", "get_window_state"]);
	assert.deepEqual(requests[1].args, { ...target, capture_mode: "ax" });
	await execute("cua_launch_app", { name: "Cold" });
	assert.deepEqual(requests.slice(2).map((r) => r.name), ["launch_app", "list_windows", "get_window_state"]);
	currentWindow = 404;
	const partial = await execute("cua_launch_app", { name: "Test" });
	assert.equal(partial.details.pid, 100);
	assert.equal(partial.details.ax_error, "bad request");
});

test("recording captures pre-action selectors and /cua-run remaps changed IDs without a model", async () => {
	const path = join(dir, ".pi", "cua-trajectories", "search");
	await execute("cua_launch_app", { name: "Test" });
	await execute("cua_set_recording", { enabled: true, output_dir: path });
	const result = await execute("cua_batch", { ...target, actions: [
		{ tool: "cua_set_value", args: { element_index: 5, value: "{{city}}" } }, batch.actions[0],
	] });
	assert.equal(result.details.completed, 2);
	await execute("cua_set_recording", { enabled: false });
	const json = await readFile(join(path, "skill.json"), "utf8");
	assert.doesNotMatch(json, /element_index|window_id|"pid"/);
	assert.deepEqual(JSON.parse(json).steps[0].selector, { role: "AXTextField", title: "Café", label: "Search" });
	currentPid = 101;
	currentWindow = 201;
	currentTree = tree.replace("[5]", "[65]").replace("[4]", "[64]");
	requests.length = 0;
	const notices: string[] = [];
	const ctx = { ui: { notify: (message: string) => notices.push(message) } };
	await commands.get("cua-run")!('search {"city":"New York"}', ctx);
	assert.deepEqual(notices, ["Completed 2 actions."]);
	assert.deepEqual(requests.filter((r) => ["set_value", "click"].includes(r.name)).map((r) => r.args), [
		{ pid: 101, window_id: 201, element_index: 65, value: "New York", post_action_wait: "none" },
		{ pid: 101, window_id: 201, element_index: 64 },
	]);
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 2);
	assert.equal(requests.filter((r) => r.name === "list_apps").length, 1);
	assert.ok(!requests.some((r) => r.name === "replay_trajectory"));
	requests.length = 0;
	await commands.get("cua-run")!("../search", ctx);
	assert.match(notices.at(-1)!, /Usage/);
	await assert.rejects(execute("cua_replay_trajectory", { path }), /Missing argument/);
	await assert.rejects(execute("cua_replay_trajectory", { path, args: { city: "Paris", other: "x" } }), /Unknown skill argument/);
	assert.equal(requests.length, 0);
	currentTree += '\n- [81] AXTextField "Café" (Search)';
	await assert.rejects(execute("cua_replay_trajectory", { path, args: { city: "test" } }), /step 1.*found 2/);
	assert.equal(requests.at(-1)?.name, "get_window_state");
});

test("replay compiles consecutive field writes into one run_steps request on one fresh snapshot", async () => {
	tokenSnapshots = true;
	replies.run_steps = () => ({ ok: true, steps: [{ ok: true }, { ok: true }], observation: { ok: true, state: snapshot() } });
	const path = join(dir, ".pi", "cua-trajectories", "two-fields");
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "skill.json"), JSON.stringify({ version: 1, steps: [
		{ tool: "cua_set_value", bundle_id: "test.app", window_title: "Form", selector: { role: "AXTextField", title: "Café", label: "Search" }, args: { value: "Paris" } },
		{ tool: "cua_set_value", bundle_id: "test.app", window_title: "Form", selector: { role: "AXTextField", title: "Name" }, args: { value: "Sam" } },
	] }));
	currentTree = '- [5] AXTextField "Café" (Search) [actions=[press]]\n- [8] AXTextField "Name" [actions=[press]]';
	requests.length = 0;
	const result = await execute("cua_replay_trajectory", { path });
	assert.equal(result.details.completed, 2);
	const batch = requests.filter((r) => r.name === "run_steps");
	assert.equal(batch.length, 1);
	assert.deepEqual((batch[0].args.steps as Array<{ tool: string; args: Record<string, unknown> }>).map((s) => [s.tool, s.args.value]), [["set_value", "Paris"], ["set_value", "Sam"]]);
	assert.ok((batch[0].args.steps as Array<{ args: Record<string, unknown> }>).every((s) => typeof s.args.element_token === "string"));
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 1);
	assert.equal(requests.filter((r) => r.name === "set_value").length, 0);
	const timings = result.details.timings_ms as { stages: Record<string, { count: number }> };
	// Distinct snapshots with identical full AX text reuse the parsed content.
	assert.equal(timings.stages.parse?.count, 1);
	assert.equal(timings.stages.compact, undefined);
});

test("replay hands a complete post-write snapshot to only the next click, otherwise scans again", async () => {
	tokenSnapshots = true;
	const path = join(dir, ".pi", "cua-trajectories", "handoff");
	await mkdir(path, { recursive: true });
	const identity = { bundle_id: "test.app", window_title: "Form" };
	await writeFile(join(path, "skill.json"), JSON.stringify({ version: 1, steps: [
		...["A", "B"].map(title => ({ ...identity, tool: "cua_set_value", selector: { role: "AXTextField", title }, args: { value: title } })),
		{ ...identity, tool: "cua_click", selector: { role: "AXButton", title: "Next" }, args: {} },
	] }));
	currentTree = '[1] AXTextField "A"\n[2] AXTextField "B"\n[3] AXButton "Next"';
	for (const extra of [{}, { truncated: true }, { on_current_space: false }, { tree_diff: "no change since s00000003" },
		{ tree_markdown: '[6] AXButton "Other"' }, { window_id: 201 }, { snapshot_id: "s00000003" }]) {
		clearSnapshots();
		requests.length = 0;
		replies.run_steps = () => ({ ok: true, steps: [{ ok: true }, { ok: true }], observation: { ok: true, state: { ...snapshot(), tree_markdown: '[9] AXButton "Next"', ...extra } } });
		const result = await execute("cua_replay_trajectory", { path });
		assert.equal(result.details.completed, 3);
		const reuse = Object.keys(extra).length === 0;
		assert.equal(requests.filter(r => r.name === "get_window_state").length, reuse ? 1 : 2);
		assert.equal(requests.at(-1)?.args.element_token, reuse ? "s00000004:9" : "s00000005:3");
	}
	replies.run_steps = () => ({ ok: true, steps: [{ ok: true }] });
	await assert.rejects(execute("cua_replay_trajectory", { path }), /not confirmed/);
	assert.equal(requests.at(-1)?.name, "run_steps");
});

test("query returns only matching controls and does not expose unpruned raw text", async () => {
	const result = await execute("cua_get_accessibility_tree", { ...target, query: "Search" });
	assert.equal(requests[0].args.query, undefined);
	assert.equal(requests[0].args.max_elements, 2000);
	assert.equal(result.details.tree_markdown, '[5] AXTextField "Café" (Search)');
	assert.doesNotMatch(JSON.stringify(result), /AXButton|actions=/);
});

test("recording rejects switching ownership and refuses to save unnamed targets", async () => {
	const path = join(dir, "unnamed");
	await execute("cua_set_recording", { enabled: true, output_dir: path });
	mockScreenshots = true;
	setIdleProbe(async () => 10_000);
	await execute("cua_screenshot", target);
	await execute("cua_click", { ...target, x: 13, y: 17 });
	const result = await execute("cua_set_recording", { enabled: false });
	assert.match(JSON.stringify(result.content), /No semantic skill saved/);
	await assert.rejects(readFile(join(path, "skill.json")), { code: "ENOENT" });
	await execute("cua_set_recording", { enabled: true, output_dir: join(dir, "other") });
	recordingDir = join(dir, "not-ours");
	await assert.rejects(execute("cua_set_recording", { enabled: false }), /changed/);
	assert.equal(requests.at(-1)?.name, "get_recording_state");
	recordingDir = undefined;
});

test("legacy replay is explicit and never sends recorded element indices", async () => {
	const path = join(dir, "legacy");
	const turn = join(path, "turn-00001");
	await mkdir(turn, { recursive: true });
	const file = join(turn, "action.json");
	await writeFile(file, JSON.stringify({ tool: "click", arguments: { ...target, element_index: 5 } }));
	await assert.rejects(execute("cua_replay_trajectory", { path, legacy: true }), /Re-record/);
	assert.equal(requests.length, 0);
	await writeFile(file, JSON.stringify({ tool: "press_key", arguments: { pid: 100, key: "return" } }));
	await execute("cua_replay_trajectory", { path, legacy: true });
	assert.deepEqual(requests.map(({ name, args }) => [name, args]), [
		["press_key", { pid: 100, key: "return" }],
	]);
});

test("smart replay repairs a renamed or shifted control only with opt-in, a free reply and a decisive margin", async () => {
	const path = join(dir, ".pi", "cua-trajectories", "renamed");
	await execute("cua_launch_app", { name: "Test" });
	await execute("cua_set_recording", { enabled: true, output_dir: path });
	await execute("cua_batch", { ...target, actions: [{ tool: "cua_click", args: { element_index: 4 } }] });
	await execute("cua_set_recording", { enabled: false });
	const skill = JSON.parse(await readFile(join(path, "skill.json"), "utf8"));
	assert.deepEqual(skill.steps[0].selector, { role: "AXButton", title: "Go", identifier: "go" });
	// Phase 1: only unrelated controls. Phase 2: the recorded control reappears under a new name.
	currentTree = '- [7] AXButton "Submit order" [id=submit]\n- [91] AXButton "Continue" [id=next]\n- [92] AXButton "Cancel" [id=cancel]';
	requests.length = 0;
	await assert.rejects(execute("cua_replay_trajectory", { path }), /found 0/);
	assert.equal(zen.length, 0, "exact replay never calls Zen");
	zenReply = ({ state, questions }) => ({
		usage: { cost: 0, opencode: { billing_source: "free" } },
		answers: { pick: {
			type: "choice", choice: "c0",
			// Candidates are offered as criteria descriptions, so decide from those, not from `state`.
			confidence: Object.values(questions.pick.criteria).some((label) => String(label).includes('"Go"')) ? 0.97 : 0.6,
			// Decisive when the renamed control is present, otherwise a near tie that must abstain.
			probabilities: Object.fromEntries((() => {
				const ids = Object.keys(questions.pick.criteria);
				const decisive = Object.values(questions.pick.criteria).some((label) => String(label).includes('"Go"'));
				return ids.map((id) => [id, id === "c0" ? (decisive ? 0.95 : 0.45) : id === "none" ? 0.05 : +(decisive ? 0 : (0.5 / (ids.length - 2)).toFixed(4))]);
			})()),
		} },
	});
	process.env.CUA_OPENCODE_API_KEY = "test-key";
	await assert.rejects(execute("cua_replay_trajectory", { path, smart: true }), /no confident replacement/);
	assert.equal(requests.filter((r) => r.name === "click").length, 0, "sensitive Submit stays out of the shortlist");
	assert.ok(!JSON.stringify(zen).includes("Submit"), "blocked labels never leave the machine");
	currentTree = '- [91] AXButton "Continue" [id=next]\n- [93] AXButton "Go"';
	await execute("cua_replay_trajectory", { path, smart: true });
	const click = requests.find((r) => r.name === "click");
	assert.deepEqual(click!.args, { pid: 100, window_id: 200, element_index: 93 });
	assert.equal(zen.at(-1)?.model, "jev-1.13-free");
	assert.equal(zen.at(-1)?.redirect, "error");
	assert.ok(zen.every((call) => call.auth === "Bearer test-key"));
	await commands.get("cua-run")!("--smart renamed", { ui: { notify() {} } });
	assert.equal(requests.filter((r) => r.name === "click").length, 2);
});

test("Zen replies are rejected when they are paid, misrouted, malformed or undecided", async () => {
	const path = join(dir, ".pi", "cua-trajectories", "reject");
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "skill.json"), JSON.stringify({ version: 1, steps: [
		{ tool: "cua_click", bundle_id: "test.app", window_title: "Form", selector: { role: "AXButton", title: "Go" }, args: {} },
	] }));
	currentTree = '- [91] AXButton "Continue" [id=next]\n- [92] AXButton "Cancel" [id=cancel]';
	await execute("cua_launch_app", { name: "Test" });
	requests.length = 0;
	await assert.rejects(execute("cua_replay_trajectory", { path, smart: true }), /CUA_OPENCODE_API_KEY/);
	process.env.SYSTEM_ONE_BASE_URL = "https://opencode.ai/zen";
	process.env.SYSTEM_ONE_API_KEY = "shared-zen-key";
	const pick = { type: "choice", choice: "c0", confidence: 0.99, probabilities: { c0: 0.9, c1: 0.05, none: 0.05 } };
	const good = { usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick } };
	const variants: Array<[Record<string, unknown>, RegExp]> = [
		[{ ...good, model: "jev-1.14" }, /pinned free model/],
		[{ ...good, usage: { cost: 0.0004 } }, /pinned free model/],
		[{ ...good, usage: { cost: 0 } }, /pinned free model/],
		[{ ...good, answers: { pick: { ...pick, choice: "c7" } } }, /invalid choice/],
		[{ ...good, answers: { pick: { ...pick, probabilities: { c0: 0.5, c1: 0.1, none: 0.1 } } } }, /invalid choice probabilities/],
		[{ ...good, answers: { pick: { ...pick, probabilities: { c0: 0.55, c1: 0.4, none: 0.05 } } } }, /no confident replacement/],
		[{ ...good, answers: { pick: { ...pick, choice: "none", probabilities: { c0: 0.2, c1: 0.1, none: 0.7 } } } }, /no confident replacement/],
	];
	for (const [reply, pattern] of variants) {
		zenReply = () => reply;
		await assert.rejects(execute("cua_replay_trajectory", { path, smart: true }), pattern);
	}
	assert.ok(zen.every((call) => call.auth === "Bearer shared-zen-key"));
	assert.equal(requests.filter((r) => r.name === "click").length, 0);
});

test("cua_execute_goal follows free decisions over approved controls, verifies completion locally and stops safely", async () => {
	const allow = [
		{ action: "press", target: { role: "AXLink", title: "Settings" } },
		{ action: "press", target: { role: "AXTab", title: "General" } },
		{ action: "set_value", target: { role: "AXTextField", label: "City" }, value: "Oslo" },
	];
	const done = { target: { role: "AXStaticText" }, value: "Saved Oslo" };
	const screens = ['[3] AXLink "Settings"', '[8] AXTab "General"', '[9] AXTextField (City) = ""', '[10] AXStaticText = "Saved Oslo"'];
	let step = 0;
	currentTree = screens[0];
	afterAction = () => { currentTree = screens[++step]; };
	requests.length = 0;
	process.env.OPENCODE_API_KEY = "opencode-key";
	zenReply = ({ state, questions }) => {
		const ids = Object.keys(questions.pick.criteria);
		// The mock sees the goal and completed actions, so pick by what has already run.
		const completed: string[] = JSON.parse(state).completed.map((step: { target: string }) => step.target);
		const choice = !completed.length ? "a0" : completed.length === 1 ? "a1" : "a2";
		return { usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice, confidence: 0.99,
			probabilities: Object.fromEntries(ids.map((id) => [id, id === choice ? 0.93 : +(0.07 / (ids.length - 1)).toFixed(4)])) } } };
	};
	const result = await execute("cua_execute_goal", { ...target, goal: "Set the city", allow, done });
	assert.equal(result.details.status, "done", JSON.stringify(result.content));
	assert.equal(result.details.completed, 3);
	// One visible approved control per screen: nothing to decide, so no model call.
	assert.equal(zen.length, 0);
	assert.deepEqual((result.details.decisions as Array<{ source: string }>).map((d) => d.source), ["deterministic", "deterministic", "deterministic"]);
	const actions = () => requests.filter((r) => r.name !== "get_window_state").map(({ name, args }) => [name, args.element_index, args.value]);
	assert.deepEqual(actions(), [["click", 3, undefined], ["click", 8, undefined], ["set_value", 9, "Oslo"]]);
	// One read per step, plus the first: no post-decision re-read without a model wait.
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 4);

	// A real branch (several approved controls visible at once) goes to Zen.
	// Only the goal text and control labels reach Zen. The set_value payload must never be serialized.
	requests.length = 0;
	step = 0;
	currentTree = '[3] AXLink "Settings"\n[8] AXTab "General"\n[9] AXTextField (City) = ""';
	afterAction = () => { currentTree = screens[3]; };
	// Several controls are visible, but the goal fully names one approved label:
	// the local scorer picks "City" without a network decision.
	const localBranch = await execute("cua_execute_goal", { ...target, goal: "Set the city", allow, done });
	assert.equal(localBranch.details.status, "done", JSON.stringify(localBranch.content));
	assert.equal(zen.length, 0);
	assert.deepEqual((localBranch.details.decisions as Array<{ source: string }>).map((d) => d.source), ["deterministic"]);
	assert.deepEqual(JSON.parse(JSON.stringify(requests.filter((r) => r.name === "set_value").map((r) => r.args.value))), ["Oslo"]);

	// A real branch where no label is named still goes to Zen. Only the goal
	// text and control labels reach Zen; the set_value payload never does.
	requests.length = 0;
	step = 0;
	zen.length = 0;
	currentTree = '[3] AXLink "Settings"\n[8] AXTab "General"\n[9] AXTextField (City) = ""';
	afterAction = () => { currentTree = screens[3]; };
	zenReply = () => ({ usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice: "a2", confidence: 1, probabilities: { a0: 0, a1: 0, a2: 1, none: 0 } } } });
	const branched = await execute("cua_execute_goal", { ...target, goal: "Finish the form now", allow, done });
	assert.equal(branched.details.status, "done", JSON.stringify(branched.content));
	assert.equal(zen.length, 1);
	assert.deepEqual((branched.details.decisions as Array<{ source: string }>).map((d) => d.source), ["jev"]);
	assert.equal(zen[0].questions.pick.criteria.a2, 'set_value {"role":"AXTextField","label":"City"}');
	assert.ok(zen.every((call) => !JSON.stringify(call).includes('"Oslo"')));
	assert.deepEqual(JSON.parse(zen[0].state).completed, []);

	currentTree = '[40] AXButton "Delete all" [id=delete]';
	await assert.rejects(execute("cua_execute_goal", { ...target, goal: "x", allow: [{ action: "press", target: { role: "AXButton", title: "Delete all" } }], done }), /non-sensitive/);
	await assert.rejects(execute("cua_execute_goal", { ...target, goal: "x", allow: [{ action: "press", target: { role: "AXTextField", title: "City" } }], done }), /Only navigation/);
	assert.equal(Value.Check(tools.get("cua_execute_goal")!.parameters, { ...target, goal: "x", allow, done, max_steps: 0 }), false);
	zen.length = 0;
	requests.length = 0;
	currentTree = '[3] AXLink "Settings"\n[8] AXTab "General"';
	zenReply = ({ questions }) => { const ids = Object.keys(questions.pick.criteria); return { usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice: "none", confidence: 0.5,
		probabilities: Object.fromEntries(ids.map((id) => [id, +(1 / ids.length).toFixed(4)])) } } }; };
	const stopped = await execute("cua_execute_goal", { ...target, goal: "Set the city", allow, done });
	assert.equal(stopped.isError, true);
	assert.equal(stopped.details.error, "no confident next action");
	assert.match(stopped.content[0].type === "text" ? stopped.content[0].text : "", /\[3\] AXLink "Settings"/);
	assert.deepEqual((stopped.details.decisions as Array<{ source: string }>).map((d) => d.source), ["abstain"]);
	assert.deepEqual(actions(), []);
});

test("cua_execute_goal reports the window and marks the action unverified if dispatch fails", async () => {
	currentTree = '[3] AXLink "Settings"\n[4] AXLink "Other"';
	process.env.CUA_OPENCODE_API_KEY = "k";
	zenReply = ({ questions }) => { const ids = Object.keys(questions.pick.criteria); return { usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice: "a0", confidence: 0.99,
		probabilities: { a0: 0.95, ...Object.fromEntries(ids.filter((i) => i !== "a0").map((id) => [id, +(0.05 / (ids.length - 1)).toFixed(4)])) } } } }; };
	requests.length = 0; failAt = 2;
	const result = await execute("cua_execute_goal", { ...target, goal: "Open settings", allow: [{ action: "press", target: { role: "AXLink", title: "Settings" } }], done: { target: { role: "AXStaticText", title: "Done" } } });
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.attempted_unverified, true);
	assert.match(String(result.details.error), /AX write failed/);
	assert.deepEqual(requests.filter((r) => r.name !== "get_window_state").map((r) => [r.name, r.args.element_index]), [["click", 3]]);
});

function prepareTokenGoal() {
	tokenSnapshots = true;
	currentTree = '[3] AXLink "Settings"';
	process.env.CUA_OPENCODE_API_KEY = "k";
	zenReply = () => ({ usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice: "a0", confidence: 1, probabilities: { a0: 1, none: 0 } } } });
	return { ...target, goal: "Open settings", allow: [{ action: "press", target: { role: "AXLink", title: "Settings" } }], done: { target: { role: "AXStaticText", title: "Done" } } };
}

const tokenDone = '[5] AXStaticText "Done"\n[9] AXButton "Back"';
const nested = { async executeTool(name: string, args: object) { return { result: await execute(name, args), isError: false }; } };

test("approved nested action fuses observation and caches its successor token", async () => {
	const goal = prepareTokenGoal();
	afterAction = () => { currentTree = tokenDone; };
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		assert.equal(name, "cua_click");
		assert.deepEqual(args, { ...target, element_index: 3 });
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "done");
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "run_steps"]);
	assert.deepEqual(requests.at(-1)?.args, { ...target, steps: [{ tool: "click", args: { ...target, element_token: "s00000001:3", post_action_wait: "none" }, expect: [{ role: "statictext", name: "Done", timeout_ms: 550 }] }], observe: { include_screenshot: false, since: null } });
	await execute("cua_click", { ...target, element_index: 9 });
	assert.deepEqual(requests.at(-1)?.args, { ...target, element_token: "s00000002:9" });
});

test("ordered goals wait natively for absent, named successors and verify the final tree", async () => {
	const goal = { ...prepareTokenGoal(), ordered: true };
	goal.allow.push({ action: "press", target: { role: "AXButton", title: "Next" } });
	const hints: unknown[] = [];
	replies.run_steps = ({ steps }) => {
		hints.push((steps as { expect?: unknown }[])[0].expect);
		currentTree = hints.length === 1 ? '[7] AXButton "Next"' : tokenDone;
		return { ok: true, steps: [{ ok: true }], observation: { ok: true, state: snapshot() } };
	};
	assert.equal((await execute("cua_execute_goal", goal, nested)).details.status, "done");
	assert.deepEqual(hints, [[{ role: "button", name: "Next", timeout_ms: 550 }], [{ role: "statictext", name: "Done", timeout_ms: 550 }]]);
	assert.deepEqual(requests.map(r => r.name), ["get_window_state", "run_steps", "run_steps"]);
});

test("unordered goals hint only on the final unused action, even when it is first in allow", async () => {
	const goal = prepareTokenGoal();
	goal.allow.unshift({ action: "press", target: { role: "AXButton", title: "Next" } });
	const hints: unknown[] = [];
	replies.run_steps = ({ steps }) => {
		hints.push((steps as { expect?: unknown }[])[0].expect);
		currentTree = hints.length === 1 ? '[7] AXButton "Next"' : tokenDone;
		return { ok: true, steps: [{ ok: true }], observation: { ok: true, state: snapshot() } };
	};
	assert.equal((await execute("cua_execute_goal", goal, nested)).details.status, "done");
	assert.deepEqual(hints, [undefined, [{ role: "statictext", name: "Done", timeout_ms: 550 }]]);
	assert.deepEqual(requests.map(r => r.name), ["get_window_state", "run_steps", "run_steps"]);
});

test("goal success receipt omits the tree, matched values and element indices", async () => {
	const goal = prepareTokenGoal();
	const done = {
		target: { role: "AXTextField", title: "Result", parent: { role: "AXRow", contains: { role: "AXStaticText", value: "Private section" } } },
		value: "Private result",
	};
	const params = { ...goal, ordered: true, success_observation: "receipt", done };
	afterAction = () => {
		currentTree = '- [1] AXRow\n  - [2] AXStaticText = "Private section"\n  - [8] AXTextField "Result" = "Private result"\n  - [9] AXButton "Unrelated control"';
	};
	const result = await execute("cua_execute_goal", params, nested);
	assert.equal(result.details.status, "done", textOf(result));
	assert.equal(result.details.completed, 1);
	assert.deepEqual(result.details.receipt, {
		target: { role: "AXTextField", title: "Result", parent: { role: "AXRow", contains: { role: "AXStaticText", value_matched: true } } },
		value_matched: true,
	});
	assert.equal(result.details.tree_markdown, undefined);
	assert.equal(result.details.snapshot_id, undefined);
	assert.doesNotMatch(JSON.stringify(result), /Private section|Private result|Unrelated control|\[8\]/);
	assert.equal((result.details.timings_ms as { stages: Record<string, unknown> }).stages.compact, undefined);
});

test("receipt mode still shows the stop tree when a native hint does not prove an exact match", async () => {
	const goal = { ...prepareTokenGoal(), success_observation: "receipt" };
	replies.run_steps = () => {
		currentTree = '[6] AXStaticText "Done later" = "Done later"';
		return { ok: true, steps: [{ ok: true }], observation: { ok: true, state: snapshot() } };
	};
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.receipt, undefined);
	assert.match(textOf(result), /Done later/);
	assert.equal(requests.filter(r => r.name === "run_steps").length, 1);
});

test("ordered expect timeout stops with the new tree, without replaying or acting on a partial match", async () => {
	const goal = { ...prepareTokenGoal(), ordered: true };
	replies.run_steps = () => ({ ok: false, steps: [{ ok: false, phase: "expect" }], observation: { ok: true, state: { ...snapshot(), tree_markdown: '[6] AXStaticText "Done later" = "Done later"' } } });
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.attempted_unverified, true);
	assert.equal(result.details.completed, 0);
	assert.match(String(result.details.tree_markdown), /Done later/);
	assert.deepEqual(requests.map(r => r.name), ["get_window_state", "run_steps"]);
});

test("goals keep value checks local, even if the title already matches", async () => {
	for (const ordered of [true, false]) {
		clearSnapshots(); requests.length = 0;
		const goal = { ...prepareTokenGoal(), ordered, done: { target: { role: "AXTextField", title: "City" }, value: "Paris" } };
		afterAction = () => { currentTree = '[6] AXTextField "City" = "London"'; };
		beforeRead = () => { if (requests.length > 1) currentTree = '[6] AXTextField "City" = "Paris"'; };
		assert.equal((await execute("cua_execute_goal", goal, nested)).details.status, "done");
		assert.equal((requests[1].args.steps as { expect?: unknown }[])[0].expect, undefined);
		assert.equal(requests[2].name, "get_window_state");
	}
});

test("denied nested action never reaches the driver; a failed fused step never retries", async () => {
	const goal = prepareTokenGoal();
	const denied = await execute("cua_execute_goal", goal, { async executeTool() {
		return { result: { content: [{ type: "text", text: "denied by policy" }] }, isError: true };
	} });
	assert.match(String(denied.details.error), /denied by policy/);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state"]);
	requests.length = 0;
	failedFusedStep = true;
	const failed = await execute("cua_execute_goal", goal, nested);
	assert.equal(failed.details.attempted_unverified, true);
	assert.match(String(failed.details.error), /fused step failed/);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "run_steps"]);
});

test("modified nested arguments use an ordinary token action and successor read", async () => {
	const goal = prepareTokenGoal();
	afterAction = () => { currentTree = tokenDone; };
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		return nested.executeTool(name, { ...args, count: 1 });
	} });
	assert.equal(result.details.status, "done");
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "click", "get_window_state"]);
	assert.equal(requests[1].args.element_token, "s00000001:3");
});

test("a focus-only or index-only change in the fused successor still allows one settle poll", async () => {
	const goal = prepareTokenGoal();
	afterAction = () => { currentTree = '[17] AXLink "Settings" [focused=true]'; };
	beforeRead = () => { if (requests.length === 3) currentTree = tokenDone; };
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "done");
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "run_steps", "get_window_state"]);
});

test("fused navigation polls through changed loading trees until a control or the done marker is ready", async () => {
	const goal = prepareTokenGoal();
	goal.allow.push({ action: "press", target: { role: "AXLink", title: "Review" } });
	zenReply = ({ questions }) => {
		const choice = Object.keys(questions.pick.criteria).find((id) => id !== "none")!;
		return { usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1, none: 0 } } } };
	};
	afterAction = () => { currentTree = '[17] AXGroup "Loading"'; };
	beforeRead = () => {
		if (requests.length === 3) currentTree = '[8] AXLink "Review"';
		if (requests.length === 5) currentTree = tokenDone;
	};
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "done");
	assert.equal(result.details.completed, 2);
	// Each screen shows one approved control, so neither step waits on Zen or re-reads.
	assert.equal(zen.length, 0);
	assert.deepEqual(requests.map(({ name }) => name), [
		"get_window_state", "run_steps", "get_window_state", "run_steps", "get_window_state",
	]);
});

function branchGoal() {
	const goal = { ...prepareTokenGoal(), goal: "Continue the flow" };
	currentTree = '[3] AXLink "Settings"\n[6] AXLink "Help"';
	goal.allow.push({ action: "press", target: { role: "AXLink", title: "Help" } });
	zenReply = () => ({ usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice: "a0", confidence: 1, probabilities: { a0: 1, a1: 0, none: 0 } } } });
	return goal;
}

test("cua_execute_goal picks a fully named approved control locally without calling Zen", async () => {
	const goal = {
		...target, goal: "Open Help",
		allow: [
			{ action: "press", target: { role: "AXLink", title: "Settings" } },
			{ action: "press", target: { role: "AXLink", title: "Help" } },
		],
		done: { target: { role: "AXStaticText", title: "Done" } },
	};
	currentTree = '[3] AXLink "Settings"\n[6] AXLink "Help"';
	afterAction = () => { currentTree = tokenDone; };
	zenReply = () => { throw new Error("Zen must not be called when the local scorer is decisive"); };
	const invoked: string[] = [];
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		invoked.push(name);
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "done", JSON.stringify({ details: result.details, text: result.content }));
	assert.equal(zen.length, 0);
	assert.deepEqual(result.details.decisions, [{ step: 1, source: "deterministic", action: 1 }]);
	assert.deepEqual(invoked, ["cua_click"]);
});

test("a control that disappears during the decision stops before any mutation", async () => {
	const goal = branchGoal();
	const decide = zenReply;
	zenReply = (body) => {
		currentTree = '[3] AXLink "Other"';
		return decide(body);
	};
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.error, "chosen control changed before dispatch");
	assert.equal(result.details.attempted_unverified, false);
	assert.equal(zen.length, 1);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state"]);
});

test("a pre-dispatch snapshot rotation refuses the original token, revalidates once and renews authorization", async () => {
	const goal = prepareTokenGoal();
	afterAction = () => { currentTree = tokenDone; };
	let authorizations = 0;
	let rotated = false;
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		authorizations++;
		// Another observation of the same row invalidates the original token even
		// though the row number and label did not change.
		if (!rotated) {
			rotated = true;
			await execute("cua_get_accessibility_tree", target);
		}
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "done", textOf(result));
	assert.equal(result.details.completed, 1);
	assert.equal(authorizations, 2);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state", "get_window_state", "run_steps"]);
	const recovery = requests.filter(r => r.name === "get_window_state")[2];
	const step = (requests.at(-1)?.args.steps as Array<{ args: { element_token: string } }>)[0];
	assert.equal(step.args.element_token.endsWith(":3"), true);
	assert.notEqual(step.args.element_token, `s00000001:3`);
	assert.equal(recovery.args.role, undefined); // the extra fresh read was not limited to a query
	assert.equal((recovery.args as { since?: unknown }).since, undefined);
	assert.equal((recovery.args as { max_elements?: unknown }).max_elements, 2000);
});

test("a second rotation on the single revalidation stops safely without another mutation", async () => {
	const goal = prepareTokenGoal();
	let authorizations = 0;
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		authorizations++;
		await execute("cua_get_accessibility_tree", target);
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.error, "AX snapshot changed before the approved goal action.");
	assert.equal(authorizations, 2);
	assert.equal(result.details.code, "stale_before_dispatch");
	assert.equal(result.details.dispatched, false);
	assert.equal(result.details.attempted_unverified, false);
	assert.equal(result.details.tree_stale, true);
	assert.match(textOf(result), /tree below predates the refused action/);
	assert.match(textOf(result), /Last observed AX tree \(stale\)/);
	assert.doesNotMatch(textOf(result), /may have run/);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state", "get_window_state", "get_window_state"]);
});

test("a stale reply after the fused request was sent is never revalidated or retried", async () => {
	const goal = prepareTokenGoal();
	staleFusedReply = true;
	let authorizations = 0;
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		authorizations++;
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "stopped");
	assert.equal(authorizations, 1);
	assert.equal(result.details.attempted_unverified, true);
	assert.equal(result.details.code, undefined);
	assert.match(textOf(result), /may have run/);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "run_steps"]);
});

test("a pre-dispatch refusal from a removed index can rebind only to the same unique selector at its new index", async () => {
	const goal = prepareTokenGoal();
	afterAction = () => { currentTree = tokenDone; };
	let authorizations = 0;
	let moved = false;
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		authorizations++;
		if (!moved) {
			moved = true;
			currentTree = '[9] AXLink "Settings"';
			await execute("cua_get_accessibility_tree", target);
		}
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "done", textOf(result));
	assert.equal(authorizations, 2);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state", "get_window_state", "run_steps"]);
	const step = (requests.at(-1)?.args.steps as Array<{ args: { element_token: string } }>)[0];
	assert.equal(step.args.element_token.endsWith(":9"), true);
});

test("a duplicate that appears during revalidation stops before dispatch with the fresh tree", async () => {
	const goal = prepareTokenGoal();
	let authorizations = 0;
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		authorizations++;
		currentTree = duplicateSettings;
		await execute("cua_get_accessibility_tree", target);
		return nested.executeTool(name, args);
	} });
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.error, "the approved control changed during revalidation; the refused action was not sent");
	assert.equal(authorizations, 1);
	assert.equal(result.details.code, "stale_before_dispatch");
	assert.equal(result.details.dispatched, false);
	assert.equal(result.details.attempted_unverified, false);
	assert.equal(result.details.tree_stale, undefined);
	assert.match(textOf(result), /Current AX tree/);
	assert.match(textOf(result), /\[4\] AXLink "Settings"/);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state", "get_window_state"]);
});

test("a policy denial after revalidation stops without another driver request", async () => {
	const goal = prepareTokenGoal();
	let authorizations = 0;
	let rotated = false;
	const result = await execute("cua_execute_goal", goal, { async executeTool(name: string, args: object) {
		authorizations++;
		if (!rotated) {
			rotated = true;
			await execute("cua_get_accessibility_tree", target);
			return nested.executeTool(name, args);
		}
		return { result: { content: [{ type: "text", text: "denied by renewed policy" }], details: { dispatched: false } }, isError: true };
	} });
	assert.equal(result.details.status, "stopped");
	assert.match(String(result.details.error), /denied by renewed policy/);
	assert.equal(authorizations, 2);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state", "get_window_state"]);
});

const duplicateSettings = '[3] AXLink "Settings"\n[4] AXLink "Settings"';

test("duplicate approved controls stop before any Zen call or mutation", async () => {
	const goal = prepareTokenGoal();
	currentTree = duplicateSettings;
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.error, "no unique approved control is available");
	assert.equal(zen.length, 0);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state"]);
});

test("a duplicate that appears during the decision stops before any mutation", async () => {
	const goal = branchGoal();
	const decide = zenReply;
	zenReply = (body) => {
		currentTree = duplicateSettings;
		return decide(body);
	};
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.error, "chosen control changed before dispatch");
	assert.equal(result.details.attempted_unverified, false);
	assert.equal(zen.length, 1);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "get_window_state"]);
});

test("an incomplete fused reply after mutation is not retried or sent through the CLI", async () => {
	const goal = prepareTokenGoal();
	lostFusedReply = true;
	const mutations: string[] = [];
	afterAction = (name) => { mutations.push(name); };
	const cliBefore = await readFile(join(dir, "calls"), "utf8");
	const result = await execute("cua_execute_goal", goal, nested);
	assert.equal(result.details.status, "stopped");
	assert.equal(result.details.attempted_unverified, true);
	assert.match(String(result.details.error), /closed the connection during run_steps/);
	assert.deepEqual(mutations, ["click"]);
	assert.deepEqual(requests.map(({ name }) => name), ["get_window_state", "run_steps"]);
	assert.equal(await readFile(join(dir, "calls"), "utf8"), cliBefore);
});

test("pixel input requires the latest matching visual, survives no intervening input, and checks HID activity", async () => {
	mockScreenshots = true;
	snapshotExtra = { capture_id: "cap" };
	let idle: number | undefined = 10_000;
	setIdleProbe(async () => idle);
	const click = { ...target, x: 5, y: 4, capture_id: "cap" };
	const look = () => execute("cua_screenshot", target);
	assert.equal((await execute("cua_click", click)).details.dispatched, false);
	for (const mismatch of [{ window_id: 201 }, { capture_id: "stale" }]) {
		await look();
		assert.equal((await execute("cua_click", { ...click, ...mismatch })).details.dispatched, false);
	}
	for (idle of [0, undefined]) {
		await look();
		assert.match(textOf(await execute("cua_click", click)), /user activity/);
	}
	idle = 10_000;
	await look();
	await execute("cua_scroll", { ...target, direction: "down" });
	assert.equal((await execute("cua_click", click)).details.dispatched, false);
	await look();
	assert.equal((await execute("cua_click", click)).isError, false);
	assert.equal((await execute("cua_click", click)).details.dispatched, false);
	assert.equal(requests.filter(r => r.name === "click").length, 1);
});

test("an idle user can still have interrupted a stale observation; a pending OCR result cannot renew it", async () => {
	setIdleProbe(async () => 4_000);
	assert.equal(await userIdle(undefined, performance.now() - 5_000), false);
	assert.equal(await userIdle(undefined, performance.now() - 1_000), true);
	const finish = beginVisual(target.pid, target.window_id);
	await guardDelivery([target]);
	finish("old");
	assert.match(String(await guardDelivery([{ ...target, x: 2, y: 4, capture_id: "old" }])), /fresh screenshot/);
});

test("busy user blocks explicit foreground and multi-step pixel input before dispatch, never background AX", async () => {
	let probes = 0;
	setIdleProbe(async () => { probes++; return 0; });
	await execute("cua_get_window_state", target);
	const args = { ...target, element_index: 4 };
	await execute("cua_click", args);
	assert.equal(probes, 0);
	assert.equal((await execute("cua_click", { ...args, delivery_mode: "foreground" })).details.dispatched, false);
	const steps = [{ tool: "click", args }];
	assert.equal((await execute("cua_run_steps", { ...target, steps, foreground_fallback: true })).details.dispatched, false);
	assert.equal((await execute("cua_run_steps", { ...target, steps: [...steps, { tool: "click", args: { x: 1, y: 3 } }] })).details.dispatched, false);
	assert.equal(probes, 2);
	assert.deepEqual(requests.map(r => r.name), ["get_window_state", "click"]);
});

test("regional screenshots return only the requested pixels at corners and interior, never the source on failure", async () => {
	const { PhotonImage } = await import("@silvia-odwyer/photon-node");
	mockScreenshots = true;
	// 10×8 RGB gradient, red = x*20, green = y*20.
	mockPng = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAICAIAAABPmPnhAAAAF0lEQVR4nGNkYAgQYWDAhVhABG4wdKUBQfcBrkogFIcAAAAASUVORK5CYII=";
	snapshotExtra = { screenshot_png_b64: mockPng, capture_id: "cap" };
	for (const [x, y] of [[0, 0], [1, 4], [7, 6]]) {
		const region = { x, y, width: 3, height: 2 };
		const result = await execute("cua_screenshot", { ...target, region });
		assert.ok(!JSON.stringify(result).includes(mockPng));
		assert.deepEqual(result.details.region, region);
		assert.equal(requests.at(-1)?.args.region, undefined);
		const image = result.content.find(p => p.type === "image")!;
		const crop = PhotonImage.new_from_byteslice(Buffer.from(image.data, "base64"));
		try {
			assert.deepEqual([crop.get_width(), crop.get_height()], [3, 2]);
			assert.deepEqual([...crop.get_raw_pixels().slice(0, 4)], [20*x, 20*y, 80, 255]);
		} finally { crop.free(); }
	}
	const bad = await execute("cua_screenshot", { ...target, region: { x: 8, y: 7, width: 3, height: 2 } });
	assert.ok(bad.isError && !JSON.stringify(bad).includes(mockPng));
	assert.equal(bad.content.some(p => p.type === "image"), false);
});

test("regional text keeps window coordinates and excludes even partially out-of-region labels", async () => {
	snapshotExtra = { capture_id: "cap" };
	replies.parse_visual_regions = () => ({ regions: [
		{ text: "Inside", x: 10, y: 20, width: 8, height: 6 },
		{ text: "Outside", x: 9, y: 20, width: 8, height: 6 },
	] });
	const result = await execute("cua_find_text", { ...target, region: { x: 10, y: 20, width: 8, height: 6 } });
	assert.deepEqual(result.details.regions, [{ text: "Inside", x: 14, y: 23 }]);
	assert.equal(result.details.capture_id, "cap");
	assert.doesNotMatch(JSON.stringify(result), /Outside/);
});

test("modern capability opts out of screenshots on cold and warm AX reads only", async () => {
	closeDaemonConnection();
	config = { get_window_state: {} };
	mockScreenshots = true;
	for (let i = 0; i < 2; i++) {
		const result = await execute("cua_get_accessibility_tree", target);
		assert.deepEqual(result.content.map(({ type }) => type), ["text"]);
		assert.deepEqual(requests.at(-1)?.args, { ...target, capture_mode: "ax", include_screenshot: false });
	}
	assert.deepEqual(setupRequests.map(({ name }) => name), ["set_agent_cursor_enabled", "get_config"]);
	const som = await execute("cua_get_window_state", { ...target, mode: "som" });
	assert.ok(som.content.some(({ type }) => type === "image"));
	assert.deepEqual(requests.at(-1)?.args, { ...target, capture_mode: "som" });
	const imageOut = join(dir, "explicit.png");
	await execute("cua_get_window_state", { ...target, image_out: imageOut });
	assert.deepEqual(requests.at(-1)?.args, { ...target, capture_mode: "ax", screenshot_out_file: imageOut });
	await callTool("get_window_state", { ...target, capture_mode: "ax", include_screenshot: true });
	assert.equal(requests.at(-1)?.args.include_screenshot, true);

	closeDaemonConnection();
	config = { get_window_state: null };
	await execute("cua_get_accessibility_tree", target);
	assert.deepEqual(requests.at(-1)?.args, { ...target, capture_mode: "ax" });
});

test("concurrent calls receive their own replies; driver errors and lost replies never retry", async () => {
	const names = ["one", "two", "three"];
	const results = await Promise.all(names.map((name) => callTool(name, {})));
	assert.deepEqual(results.map((result) => result.details.name), names);
	await assert.rejects(callTool("driver_error", {}), /bad request/);
	await assert.rejects(callTool("lost_reply", {}), /closed the connection/);
	await assert.rejects(callTool("timeout", {}, { timeout: 100 }), /timed out/);
	assert.equal(await readFile(join(dir, "calls"), "utf8"), "");
});


// assert.deepEqual(requests, []) narrows the array type; read it again untyped.
function lastRequest() {
	return (requests as Array<{ name: string; args: Record<string, unknown> }>).at(-1);
}

// ---------------------------------------------------------------------------
// Snapshot identity, stale indices, unverified outcomes and the native surface
// ---------------------------------------------------------------------------

test("an index outside the live snapshot or a superseded snapshot_id is refused before dispatch", async () => {
	tokenSnapshots = true;
	const read = await execute("cua_get_accessibility_tree", { ...target, query: "Search" });
	assert.match(read.content[0].type === "text" ? read.content[0].text : "", /snapshot=s00000001 .*query=Search/);
	requests.length = 0;
	const stale = await execute("cua_click", { ...target, element_index: 7 });
	assert.equal(stale.isError, true);
	assert.match(String(stale.details.error), /Index 7 is not in live snapshot s00000001 \(query "Search"\)/);
	const superseded = await execute("cua_set_value", { ...target, element_index: 5, value: "x", snapshot_id: "s00000009" });
	assert.match(String(superseded.details.error), /Snapshot s00000009 is superseded/);
	assert.deepEqual(requests, []);
	await execute("cua_set_value", { ...target, element_index: 5, value: "x", snapshot_id: "s00000001" });
	assert.deepEqual(lastRequest()?.args, { ...target, element_token: "s00000001:5", value: "x", post_action_wait: "none" });
});

test("a batch refused at step 1 before dispatch keeps the live snapshot and reads nothing", async () => {
	tokenSnapshots = true;
	await execute("cua_get_accessibility_tree", target);
	requests.length = 0;
	const result = await execute("cua_batch", { ...target, actions: [{ tool: "cua_click", args: { element_index: 99 } }] });
	assert.equal(result.isError, true);
	assert.equal(result.details.dispatched, false);
	assert.deepEqual(requests, []);
	await execute("cua_click", { ...target, element_index: 4 });
	assert.equal(lastRequest()?.args.element_token, "s00000001:4");
});

test("a dispatched failure labels its recovery read, and compaction keeps the earlier queried read as evidence", async () => {
	tokenSnapshots = true;
	const queried = await execute("cua_get_accessibility_tree", { ...target, query: "Go" });
	failAt = 3;
	const failed = await execute("cua_batch", { ...target, actions: [batch.actions[0], { tool: "cua_set_value", args: { element_index: 5, value: "v" } }] });
	assert.equal(failed.details.ax_role, "recovery");
	assert.match(failed.content[0].type === "text" ? failed.content[0].text : "", /Recovery read .*\n.*ax_role=recovery/);
	const { compactContext } = await import("../src/context.js");
	const message = (toolName: string, result: CuaResult, i: number) => ({ role: "toolResult" as const, toolName, toolCallId: `c${i}`, timestamp: i, isError: !!result.isError, content: result.content, details: result.details });
	const messages = [message("cua_get_accessibility_tree", queried, 0), message("cua_batch", failed, 1)];
	const compact = compactContext({ type: "context", messages } as never)!.messages;
	const evidence = JSON.stringify(compact[0]);
	assert.match(evidence, /Evidence only: snapshot s00000001 was superseded by s00000004/);
	assert.match(evidence, /AXButton/);
});

test("launch keeps the read's snapshot identity and Space metadata", async () => {
	tokenSnapshots = true;
	snapshotExtra = { on_current_space: false, off_space_staleness: "This window is on another Space" };
	const result = await execute("cua_launch_app", { name: "Test" });
	assert.equal(result.details.snapshot_id, "s00000002");
	assert.equal(result.details.on_current_space, false);
	assert.match(result.content[0].type === "text" ? result.content[0].text : "", /on_current_space=false ax_role=live\n⚠ Window is on another Space/);
});

test("replay sends a fresh snapshot token, never a raw index, on token drivers", async () => {
	tokenSnapshots = true;
	const path = join(dir, ".pi", "cua-trajectories", "tokens");
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "skill.json"), JSON.stringify({ version: 1, steps: [
		{ tool: "cua_click", bundle_id: "test.app", window_title: "Form", selector: { role: "AXButton", identifier: "go" }, args: {} },
	] }));
	await execute("cua_replay_trajectory", { path });
	const click = requests.find((r) => r.name === "click")!;
	assert.equal(click.args.element_index, undefined);
	assert.match(String(click.args.element_token), /^s[0-9a-f]{8}:4$/);
});

test("an unverified input is read back in the same call, and blocks the next input when that read fails", async () => {
	replies.type_text = () => ({ effect: "unverifiable", delivery: { mode: "background" } });
	const typed = await execute("cua_type_text", { ...target, text: "Test User", element_index: 5 });
	assert.match(textOf(typed), /"effect":"unverifiable"[\s\S]*Read 1 time\(s\) in this call[^\n]*next input is not blocked[\s\S]*\[5\] AXTextField "Café"/);
	assert.deepEqual(requests.map((r) => r.name), ["type_text", "get_window_state"]);
	assert.equal((await execute("cua_press_key", { pid: 100, key: "tab" })).isError, false);
	await execute("cua_get_window_state", target);
	failAt = requests.length + 2;
	const unread = await execute("cua_type_text", { ...target, text: "Test User", element_index: 5 });
	assert.match(textOf(unread), /The read after the type_text failed[\s\S]*Read the window before any further input/);
	const blocked = await execute("cua_type_text", { ...target, text: "Test User", element_index: 5 });
	assert.equal(blocked.isError, true);
	assert.match(String(blocked.details.error), /previous type_text on pid 100 was not verified/);
	assert.equal(requests.filter((r) => r.name === "type_text").length, 2);
	await execute("cua_get_window_state", target);
	replies.type_text = () => ({ ok: true });
	await execute("cua_press_key", { pid: 100, key: "return" });
	assert.equal(requests.at(-1)?.name, "press_key");
});

test("off-Space reconciliation needs two identical reads at least 250 ms after the input, taken inside the input's own call", async () => {
	snapshotExtra = { on_current_space: false, off_space_staleness: "other Space" };
	await execute("cua_get_window_state", target);
	replies.set_value = () => ({ committed: "unproven", effect: "unverifiable" });
	const started = Date.now();
	const written = await execute("cua_set_value", { ...target, element_index: 5, value: "Test User" });
	assert.ok(Date.now() - started >= 500);
	assert.match(textOf(written), /Read 2 time\(s\) in this call[\s\S]*reconciled by two matching off-Space reads/);
	assert.deepEqual(requests.map((r) => r.name), ["get_window_state", "set_value", "get_window_state", "get_window_state"]);
	const allowed = await execute("cua_click", { ...target, element_index: 4 });
	assert.equal(allowed.isError, false);
	assert.equal(requests.filter((r) => r.name === "set_value").length, 1);
});

test("a batch stops after a step the driver could not verify", async () => {
	replies.set_value = () => ({ effect: "unverifiable" });
	const result = await execute("cua_batch", { ...target, actions: [
		{ tool: "cua_set_value", args: { element_index: 5, value: "Test User" } },
		{ tool: "cua_press_key", args: { key: "return" } },
	] });
	assert.equal(result.isError, true);
	assert.equal(result.details.unverified_step, 1);
	assert.equal(result.details.completed, 1);
	assert.deepEqual(requests.map((r) => r.name), ["set_value", "get_window_state"]);
});

test("cua_run_steps sends live tokens and checks, remembers the observation, and refuses stale indices", async () => {
	tokenSnapshots = true;
	await execute("cua_get_accessibility_tree", target);
	requests.length = 0;
	replies.run_steps = () => ({ ok: true, steps: [{ ok: true }, { ok: true }], observation: { ok: true, state: { pid: 100, window_id: 200, snapshot_id: "s000000aa", tree_markdown: '- [4] AXButton "Go"\n- [7] AXButton "Next"' } } });
	const result = await execute("cua_run_steps", { ...target, steps: [
		{ tool: "set_value", args: { element_index: 5, value: "x" } },
		{ tool: "click", args: { element_index: 4 }, expect: [{ role: "button", name: "Next" }] },
	], session: "fixture" });
	assert.equal(result.isError, false);
	assert.match(result.content[0].type === "text" ? result.content[0].text : "", /2\/2 steps ok[\s\S]*snapshot=s000000aa[\s\S]*\[7\] AXButton "Next"/);
	assert.deepEqual(requests[0].args, { ...target, session: "fixture", observe: { include_screenshot: false }, steps: [
		{ tool: "set_value", args: { pid: 100, window_id: 200, element_token: "s00000001:5", value: "x", post_action_wait: "none" } },
		{ tool: "click", args: { pid: 100, window_id: 200, element_token: "s00000001:4", post_action_wait: "none" }, expect: [{ role: "button", name: "Next" }] },
	] });
	await execute("cua_click", { ...target, element_index: 7 });
	assert.equal(requests.at(-1)?.args.element_token, "s000000aa:7");
	requests.length = 0;
	const stale = await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { element_index: 5 } }] });
	assert.match(String(stale.details.error), /not in live snapshot s000000aa/);
	const after = await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { role: "button", name: "Next" } }, { tool: "click", args: { element_index: 4 } }] });
	assert.match(String(after.details.error), /Step 2 \(click\): its element_index is from the screen before step 1/);
	assert.deepEqual(requests, []);
});

test("a lost run_steps reply is never resent and blocks further input until a read", async () => {
	lostRunSteps = true;
	const lost = await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { element_index: 4 } }] });
	assert.match(String(lost.details.error), /reply was lost after dispatch/);
	assert.equal(requests.filter((r) => r.name === "run_steps").length, 1);
	assert.match(String((await execute("cua_click", { ...target, element_index: 4 })).details.error), /run_steps on pid 100 was not verified/);
	assert.equal(requests.filter((r) => r.name === "click").length, 0);
});



function textOf(result: CuaResult): string {
	return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
}
const sid = (n: number) => `s${n.toString(16).padStart(8, "0")}`;

test("X-run bug: cua_list_apps filters locally and never sends the filter the driver rejects", async () => {
	replies.list_apps = (args) => "filter" in args ? { error: "list_apps: unknown argument filter" } : { apps: [
		{ name: "Finder", bundle_id: "com.apple.finder", pid: 460, running: true },
		{ name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 437, running: true },
	] };
	const chrome = await execute("cua_list_apps", { filter: "chrome" });
	assert.deepEqual(lastRequest()?.args, {});
	assert.deepEqual((chrome.details.apps as Array<{ pid: number }>).map((app) => app.pid), [437]);
	assert.equal(JSON.parse(textOf(chrome)).apps[0].name, "Google Chrome");
	assert.equal(((await execute("cua_list_apps", { filter: " " })).details.apps as unknown[]).length, 2);
	assert.match(textOf(await execute("cua_list_apps", { filter: "x.com" })), /^\{"apps":\[\]\}\nNo app name or bundle_id contains "x\.com" \(2 apps listed/);
});

test("X-run bug: a passed expect on an unproven write is shown with what it observed, not as unverified", async () => {
	tokenSnapshots = true;
	currentTree = '- [5] AXTextArea "Post text" [actions=[press]]';
	await execute("cua_get_accessibility_tree", target);
	const observed = '[5] AXTextArea "Post text" value="pi-cua-driver: drive macOS apps via the accessibility tree, …"';
	const reply = (ok: boolean) => ({ ok: true, steps: [{
		ok: true, committed: "unproven", message: "📨 Sent (unverified) AXValue on [5] AXTextArea. Commit unproven.",
		expect: [{ check: 'AXTextArea with text "pi-cua-driver" is shown, value contains "pi-cua-driver"', observed, ok, waited_ms: 175 }],
	}], observation: { ok: true, state: snapshot() } });
	replies.run_steps = () => reply(true);
	const step = { tool: "set_value", args: { element_index: 5, value: "pi-cua-driver: drive macOS apps" }, expect: [{ role: "AXTextArea", value_contains: "pi-cua-driver" }] };
	const proven = textOf(await execute("cua_run_steps", { ...target, steps: [step] }));
	assert.ok(proven.includes(`step 1 expect passed: AXTextArea with text "pi-cua-driver" is shown, value contains "pi-cua-driver"; observed: ${observed}`));
	assert.doesNotMatch(proven, /sent but not verified/);
	assert.match(proven, /That is the proof for this write[^\n]*another read or verify call will not add to it/);
	snapshotExtra = { on_current_space: false };
	const offSpace = textOf(await execute("cua_run_steps", { ...target, steps: [step] }));
	snapshotExtra = {};
	assert.match(offSpace, /expect passed[\s\S]*Read 1 time\(s\) in this call[\s\S]*reconciled by two matching off-Space reads/);
	await execute("cua_get_accessibility_tree", target);
	replies.run_steps = () => reply(false);
	const failed = textOf(await execute("cua_run_steps", { ...target, steps: [step] }));
	assert.match(failed, /sent but not verified[\s\S]*step 1 expect FAILED/);
});

const xHome = [
	'- [5] AXTextField "Address and search bar" = "x.com/home" [actions=[press]]',
	'- AXGroup "Primary"',
	'  - [27] AXLink "Home (New unread posts)" [actions=[press]]',
	'  - [43] AXLink "Profile" [actions=[press]]',
	'- [47] AXLink "Post" [actions=[press]]',
].join("\n");
const xProfile = [
	'- [23] AXTextField "Address and search bar" = "x.com/ada" [actions=[press]]',
	'- AXGroup "Primary"',
	'  - [43] AXLink "Home (New unread posts)" [actions=[press]]',
	'  - [59] AXLink "Profile" [actions=[press]]',
	'- AXGroup "Profile timelines"',
	'  - [83] AXRadioButton "Posts" [actions=[press]]',
	'  - [88] AXRadioButton "Replies" [actions=[press]]',
	'- AXGroup "Timeline: Ada’s posts"',
	'  - [97] AXGroup "Pinned Ada @ada Oct 27 I shrank Islamabad into a tiny planet you can walk around in your browser"',
	'    - AXGroup "2 replies, 3 reposts, 7 likes"',
	'      - [113] AXPopUpButton "3 reposts. Reposted" [actions=[press]]',
].join("\n");

const xLoading = xProfile.split("\n").slice(0, 4).join("\n");

function xDriver(performed: string[], observe = true) {
	return (args: Record<string, unknown>) => {
		const reported: Array<Record<string, unknown>> = [];
		for (const [index, step] of (args.steps as Array<{ tool: string; args: Record<string, unknown>; expect?: Array<Record<string, unknown>> }>).entries()) {
			const name = String(step.args.name);
			if (currentTree === xLoading) currentTree = xProfile;
			if (!new RegExp(`\\[\\d+\\] AX${step.args.role} "${name}"`, "i").test(currentTree)) {
				reported.push({ index, tool: step.tool, ok: false, phase: "find", message: `no ${step.args.role} named "${name}" appeared within 3000 ms` });
				break;
			}
			performed.push(`${step.tool} ${name}`);
			if (name === "Profile") currentTree = xLoading;
			const expect = (step.expect ?? []).map((check) => {
				if (check.name === undefined) return { check: JSON.stringify(check), ok: currentTree.includes(String(check.value_contains)) };
				if (currentTree === xLoading) currentTree = xProfile;
				return { check: JSON.stringify(check), ok: new RegExp(`AX${check.role}[^\\n]*"${check.name}`, "i").test(currentTree) };
			});
			reported.push({ index, tool: step.tool, ok: expect.every((check) => check.ok), message: `Performed AXPress on [43] AXLink "${name}".`, expect });
		}
		return { ok: reported.every((step) => step.ok), executed: reported.length, steps: reported,
			...(observe && { observation: { ok: true, state: { pid: 100, window_id: 200, snapshot_id: "s000000b0", tree_markdown: currentTree } } }) };
	};
}

test("X-run 10:20: click Profile, wait for the pinned post and read it in one cua_run_steps call; the URL expect of 10:20:24 passed before the timeline loaded, and query Pinned showed no rows at 10:20:29 and 10:42:14", async () => {
	tokenSnapshots = true;
	const plans: Array<[Record<string, unknown>, boolean]> = [
		[{ role: "textfield", value_contains: "x.com/ada" }, false],
		[{ role: "group", name: "Pinned", timeout_ms: 8000 }, true],
	];
	for (const [check, shows] of plans) {
		currentTree = xHome;
		requests.length = 0;
		const performed: string[] = [];
		replies.run_steps = xDriver(performed);
		const result = await execute("cua_run_steps", { ...target, steps: [
			{ tool: "click", args: { role: "link", name: "Profile" }, expect: [check] },
		], observe: { query: "Pinned" } });
		assert.deepEqual(requests.map((r) => r.name), ["run_steps"]);
		assert.deepEqual(requests[0].args.steps, [{ tool: "click", args: { pid: 100, window_id: 200, role: "link", name: "Profile", post_action_wait: "none" }, expect: [check] }]);
		assert.deepEqual(requests[0].args.observe, { since: null, max_elements: 2000, include_screenshot: false });
		assert.deepEqual(performed, ["click Profile"]);
		assert.equal(result.isError, false);
		assert.match(textOf(result), /^run_steps: 1\/1 steps ok\.\nstep 1 expect passed/);
		assert.equal(textOf(result).split("\n").slice(2).join("\n"), `pid=100 window_id=200 snapshot=s000000b0 query=Pinned ax_role=observation\n${shows
			? 'AXGroup "Timeline: Ada’s posts"\n  [97] AXGroup "Pinned Ada @ada Oct 27 I shrank Islamabad into a tiny planet you can walk around in your browser"'
			: "(no matching AX controls)"}`);
	}
});

test("the next named target supplies the wait only on the same window with a nonzero timeout", async () => {
	for (const [args, timeout_ms, quiet] of [[{}, 500, true], [{ window_id: 201 }, 500, false], [{ nth: 1 }, 500, false], [{}, 0, false]] as const) {
		await execute("cua_run_steps", { ...target, steps: [
			{ tool: "click", args: { role: "link", name: "Profile" } },
			{ tool: "click", args: { role: "button", name: "Details", ...args }, timeout_ms },
		] });
		const wire = requests.at(-1)?.args.steps as { args: Record<string, unknown> }[];
		assert.equal(wire[0].args.post_action_wait, quiet ? "none" : undefined);
		assert.equal(wire[1].args.post_action_wait, undefined);
	}
});

test("X-run 10:20: a foreseen target missing from the opened page stops there, sends no later step and returns the fresh tree", async () => {
	tokenSnapshots = true;
	for (const observe of [true, false]) {
		currentTree = xHome;
		await execute("cua_get_accessibility_tree", target);
		requests.length = 0;
		const performed: string[] = [];
		replies.run_steps = xDriver(performed, observe);
		const result = await execute("cua_run_steps", { ...target, steps: [
			{ tool: "click", args: { role: "link", name: "Profile" } },
			{ tool: "click", args: { role: "radiobutton", name: "Highlights" } },
			{ tool: "click", args: { role: "radiobutton", name: "Media" } },
		] });
		assert.deepEqual(performed, ["click Profile"]);
		assert.deepEqual(requests.map((r) => r.name), observe ? ["run_steps"] : ["run_steps", "get_window_state"]);
		assert.equal(result.isError, true);
		assert.equal(result.details.failed_step, 2);
		assert.match(textOf(result), /1\/3 steps ok; stopped at step 2 \(find\): no radiobutton named "Highlights"[\s\S]*Steps after step 2 were not run[\s\S]*\[83\] AXRadioButton "Posts"[\s\S]*\[97\] AXGroup "Pinned/);
		assert.equal((await execute("cua_click", { ...target, element_index: 83 })).isError, false);
	}
});

test("Slack replay: an absent Space flag is checked with list_windows, and the click's own reply flags the unchanged title", async () => {
	process.env.PI_CUA_FOREGROUND = "never";
	const reads: object[] = [slack.firstRead, slack.onRead("s00000562", 1797601647686570), slack.noChange("s00000563", "s00000562", 1797601647686570, "on")];
	replies.get_window_state = () => reads.shift();
	replies.click = () => slack.pressReply;
	replies.list_windows = () => ({ windows: [slack.listedWindow] });
	const first = await execute("cua_get_window_state", { ...target, query: "Alex" });
	assert.match(textOf(first), /on_current_space=false/);
	const pressed = textOf(await execute("cua_click", { ...target, element_index: 118, snapshot_id: "s0000055f" }));
	assert.equal(requests.find((r) => r.name === "click")?.args.element_token, "s0000055f:118");
	assert.match(pressed, /Read 2 time\(s\) in this call[\s\S]*reconciled by two matching off-Space reads[^\n]*does not prove the click worked/);
	assert.match(pressed, /Window title is unchanged \("Build Team \(DM\)[^"]*"\) after pressing AXRow "Alex Doe \(active\)"[^\n]*do not press the row again/);
	assert.deepEqual(requests.map((r) => r.name), ["get_window_state", "click", "get_window_state", "list_windows", "get_window_state", "list_windows"]);
	assert.ok(requests.filter((r) => r.name === "get_window_state").every((r) => r.args.query === undefined && r.args.max_elements === 2000 && r.args.since === undefined));
	assert.equal((await execute("cua_click", { ...target, element_index: 102 })).isError, false);
});

test("X-run 12:20 and Slack-run 13:03: a query read keeps a multi-line composer value whole and every index usable (13:02:55 refused index 37)", async () => {
	tokenSnapshots = true;
	currentTree = [
		'- [30] AXButton "Reload" [actions=[press]]',
		'- [37] AXStaticText = "Alex Doe"',
		'- [85] AXTextArea "Post text" = "pi-cua-driver lets Pi drive macOS apps.',
		'It reads the AX tree, fills forms in one batch. Recorded flows replay with no model call.',
		'One Chrome snapshot: 12,585 → 1,068 tokens.',
		'Case in point: this tweet." [actions=[press]]',
	].join("\n");
	const whole = '[85] AXTextArea "Post text" = "pi-cua-driver lets Pi drive macOS apps.\\nIt reads the AX tree, fills forms in one batch. Recorded flows replay with no model call.\\nOne Chrome snapshot: 12,585 → 1,068 tokens.\\nCase in point: this tweet."';
	for (const query of ["Recorded flows", "pi-cua-driver", "Case in point", "tokens|nothing"]) {
		const read = await execute("cua_get_accessibility_tree", { ...target, query });
		assert.equal(read.details.tree_markdown, whole, query);
		assert.equal(lastRequest()?.args.query, undefined);
	}
	assert.equal((await execute("cua_click", { ...target, element_index: 37 })).isError, false);
	replies.run_steps = (args) => {
		assert.deepEqual(args.observe, { since: null, max_elements: 2000, include_screenshot: false });
		return { ok: true, steps: [{ ok: true }], observation: { ok: true, state: snapshot() } };
	};
	const stepped = textOf(await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { element_index: 30 } }], observe: { query: "Recorded flows" } }));
	assert.ok(stepped.includes(whole));
	assert.equal((await execute("cua_click", { ...target, element_index: 37 })).isError, false);
});

test("Slack-run 12:28: index 45 was listed as the 1:1 row, the driver acted on an unnamed static text and said confirmed; the group DM opened", async () => {
	currentTree = '- [41] AXTextField = "Alex" (Channel or user name) [actions=[press]]\n- [45] AXRow (Alex Doe (away)) [actions=[press]]\n- [57] AXRow (Sam Roe, Alex Doe) [actions=[press]]';
	await execute("cua_get_window_state", target);
	replies.click = () => ({ delivery: { mode: "background" }, effect: "confirmed", evidence: [{ kind: "value_readback" }], route: "synthetic_events",
		summary: '✅ Selected nearest AXRow for [45] AXStaticText ""; AX selection write was unavailable, so a coordinate click was delivered and confirmed by stable AXSelected read-back.' });
	replies.list_windows = () => ({ windows: [{ pid: 100, window_id: 200, title: "Sam Roe, Alex Doe (DM) - Acme - Slack" }] });
	const wrong = await execute("cua_click", { ...target, element_index: 45 });
	assert.match(textOf(wrong), /"effect":"confirmed"[\s\S]*⚠ The driver acted on \[45\] AXStaticText, but your last read listed \[45\] as AXRow "Alex Doe \(away\)"[^\n]*do not type or send[\s\S]*Window title now: "Sam Roe, Alex Doe \(DM\) - Acme - Slack"/);
	assert.match(String(wrong.details.target_mismatch), /acted on \[45\] AXStaticText/);
	assert.deepEqual(requests.map((r) => r.name), ["get_window_state", "click", "list_windows"]);
	assert.match(String((await execute("cua_type_text", { ...target, text: "hello" })).details.error), /previous click on pid 100 was not verified/);
	await execute("cua_get_window_state", target);
	requests.length = 0;
	replies.click = () => ({ effect: "confirmed", summary: 'Performed AXPress on [45] AXRow "".' });
	const right = await execute("cua_click", { ...target, element_index: 45 });
	assert.doesNotMatch(textOf(right), /driver acted on/);
	assert.deepEqual(requests.map((r) => r.name), ["click"]);
	replies.run_steps = () => ({ ok: true, steps: [{ ok: true, message: 'Selected nearest AXRow for [45] AXStaticText "".' }], observation: { ok: true, state: snapshot() } });
	const stepped = textOf(await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { element_index: 45 } }] }));
	assert.match(stepped, /Step 1: ⚠ The driver acted on \[45\] AXStaticText/);
	assert.match(String((await execute("cua_type_text", { ...target, text: "hello" })).details.error), /previous run_steps on pid 100 was not verified/);
});

test("Slack-run 12:29:05: a no-change reply that names the row under another index drops the carried indices, so index 45 is refused before any click", async () => {
	tokenSnapshots = true;
	currentTree = '- [124] AXRow (Alex Doe (away)) [actions=[press]]';
	await execute("cua_get_window_state", { ...target, query: "Alex" });
	const first = lastRequest();
	replies.get_window_state = () => ({ pid: 100, window_id: 200, snapshot_id: "s0000002d", since: "s00000001", since_status: "diff",
		tree_diff: 'since s00000001: 2 added, 0 changed, 0 removed.\n+ [41] AXTextField = "Alex" (Channel or user name) [actions=[press]]\n+ [45] AXRow (Alex Doe (away)) [actions=[press]]' });
	assert.equal(first?.name, "get_window_state");
	await execute("cua_get_window_state", { ...target, query: "Alex", since: "latest" });
	replies.get_window_state = () => ({ pid: 100, window_id: 200, snapshot_id: "s0000002e", since: "s0000002d", since_status: "no_change",
		tree_diff: 'no change since s0000002d; focused element is [34] AXRow "Alex Doe (away)". Rows and indices are as before; use snapshot_id s0000002e in element_tokens (s0000002e:N).' });
	const read = textOf(await execute("cua_get_window_state", { ...target, query: "Alex", since: "latest" }));
	assert.match(read, /driver names \[34\] AXRow "Alex Doe \(away\)" as focused, but the rows carried from earlier reads list that control as \[(?:45|124)\][^\n]*read the window without since/);
	const refused = await execute("cua_click", { ...target, element_index: 45 });
	assert.match(String(refused.details.error), /Index 45 is not in live snapshot s0000002e/);
	assert.equal(requests.filter((r) => r.name === "click").length, 0);
});

test("Slack-runs 13:26 and 13:29: a background click that leaves the window unchanged is sent once more in the foreground when the user is idle, and the app's route is learned", async () => {
	process.env.PI_CUA_FOREGROUND = "idle";
	let idle = 10_000;
	setIdleProbe(async () => idle);
	const dm = "Alex Doe (DM) - Acme - Slack";
	const noop = { delivery: { mode: "background" }, effect: "suspected_noop", escalation: { reason: "suspected_noop", target: "foreground" }, route: "accessibility", summary: 'Sent, but probably had no effect: Performed AXPress on [102] AXRow "".' };
	let title = slack.title;
	let n = 0x700;
	let pressed = 0;
	replies.get_window_state = () => {
		const read = slack.onRead(sid(n++), 1 + pressed);
		return { ...read, window_title: title, tree_markdown: pressed ? read.tree_markdown.replace("(Alex Doe (active)) [actions", "(Alex Doe (active)) [selected, actions") : read.tree_markdown };
	};
	replies.list_apps = () => ({ apps: [{ pid: 100, bundle_id: "com.example.chat" }] });
	replies.click = (args) => {
		pressed++;
		if (args.delivery_mode !== "foreground") return noop;
		title = dm;
		return { delivery: { mode: "foreground" }, effect: "confirmed", summary: 'Performed AXPress on [102] AXRow "".' };
	};
	const clicks = () => requests.filter((r) => r.name === "click").map((r) => r.args.delivery_mode ?? "background");
	await execute("cua_get_window_state", target);
	const opened = await execute("cua_click", { ...target, element_index: 102 });
	assert.deepEqual(clicks(), ["background", "foreground"]);
	assert.match(textOf(opened), /background click on AXRow "Alex Doe \(active\)" did not change the window[^\n]*The user was idle, so it was sent once more in the foreground[^\n]*title is now "Alex Doe \(DM\) - Acme - Slack"/);
	assert.deepEqual(opened.details.escalated, { to: "foreground", changed: true });
	assert.deepEqual(JSON.parse(await readFile(join(dir, ".pi", "cua-routes.json"), "utf8")), { "com.example.chat|click|AXRow|current-space": { route: "foreground", wins: 1 } });
	clearSnapshots();
	requests.length = 0;
	title = slack.title;
	pressed = 0;
	await execute("cua_get_window_state", target);
	const direct = textOf(await execute("cua_click", { ...target, element_index: 102 }));
	assert.deepEqual(clicks(), ["foreground"]);
	assert.match(direct, /Sent in the foreground: a background click on AXRow has not worked in this app before/);
	clearSnapshots();
	requests.length = 0;
	title = slack.title;
	pressed = 0;
	const works = replies.click;
	replies.click = () => ({ delivery: { mode: "foreground" }, effect: "unverifiable", summary: "Sent, effect not verified." });
	await execute("cua_get_window_state", target);
	assert.match(textOf(await execute("cua_click", { ...target, element_index: 102 })), /did not change this time either, so that route was dropped/);
	assert.deepEqual(JSON.parse(await readFile(join(dir, ".pi", "cua-routes.json"), "utf8")), {});
	replies.click = works;
	clearSnapshots();
	requests.length = 0;
	pressed = 0;
	idle = 200;
	await execute("cua_get_window_state", target);
	const busy = textOf(await execute("cua_click", { ...target, element_index: 102 }));
	assert.deepEqual(clicks(), ["background"]);
	assert.match(busy, /not repeated in the foreground because the user is using the keyboard or mouse/);
	for (const policy of ["ask", "never"]) {
		process.env.PI_CUA_FOREGROUND = policy;
		idle = 10_000;
		clearSnapshots();
		requests.length = 0;
		pressed = 0;
		await execute("cua_get_window_state", target);
		const kept = await execute("cua_click", { ...target, element_index: 102 });
		assert.deepEqual(clicks(), ["background"], policy);
		if (policy === "ask") assert.match(textOf(kept), /ask the user before one foreground click/);
	}
});

test("Slack-run 13:27:17: a key the driver says did not arrive is sent once in the foreground; a key with no such report is not", async () => {
	process.env.PI_CUA_FOREGROUND = "idle";
	setIdleProbe(async () => 10_000);
	let n = 0x900;
	let closed = false;
	replies.get_window_state = () => ({ ...slack.onRead(sid(n++), 1), window_title: closed ? "Other - Slack" : slack.title });
	replies.list_apps = () => ({ apps: [{ pid: 100, bundle_id: "com.example.chat" }] });
	let hinted = true;
	replies.press_key = (args) => {
		if (args.delivery_mode === "foreground") closed = true;
		return { delivery: { mode: args.delivery_mode ?? "background" }, effect: "unverifiable", ...(hinted && { escalation: { reason: "delivery_failed", target: "foreground" } }), summary: "Sent, effect not verified: Pressed escape on pid 100." };
	};
	const keys = () => requests.filter((r) => r.name === "press_key").map((r) => r.args.delivery_mode ?? "background");
	await execute("cua_get_window_state", target);
	const escaped = await execute("cua_press_key", { ...target, key: "escape" });
	assert.deepEqual(keys(), ["background", "foreground"]);
	assert.match(textOf(escaped), /background press_key did not change the window[^\n]*sent once more in the foreground[^\n]*title is now "Other - Slack"/);
	await rm(join(dir, ".pi", "cua-routes.json"));
	clearSnapshots();
	requests.length = 0;
	closed = false;
	hinted = false;
	await execute("cua_get_window_state", target);
	await execute("cua_press_key", { ...target, key: "escape" });
	assert.deepEqual(keys(), ["background"]);
});

test("a click that changed the window, or one on a send button, is never repeated in the foreground", async () => {
	process.env.PI_CUA_FOREGROUND = "idle";
	setIdleProbe(async () => 10_000);
	currentTree = '- [4] AXButton "Go" [actions=[press]]\n- [9] AXButton "Send" [actions=[press]]';
	replies.click = () => ({ effect: "unverifiable", summary: "Sent, effect not verified." });
	await execute("cua_get_window_state", target);
	afterAction = () => { currentTree = '- [4] AXButton "Go" [actions=[press]]\n- [9] AXButton "Send" [actions=[press]]\n- [12] AXButton "Done" [actions=[press]]'; };
	await execute("cua_click", { ...target, element_index: 4 });
	afterAction = () => {};
	await execute("cua_get_window_state", target);
	await execute("cua_click", { ...target, element_index: 9 });
	assert.ok(requests.filter((r) => r.name === "click").every((r) => r.args.delivery_mode === undefined));
});

test("Slack-run 13:02:48: a failed expect with an unchanged window re-sends that step once in the foreground when the user is idle", async () => {
	process.env.PI_CUA_FOREGROUND = "idle";
	let idle = 10_000;
	setIdleProbe(async () => idle);
	let n = 0x800;
	replies.get_window_state = () => slack.onRead(sid(n++), 1);
	replies.list_apps = () => ({ apps: [{ pid: 100, bundle_id: "com.example.chat" }] });
	const modes: unknown[] = [];
	replies.run_steps = (args) => {
		modes.push(args.delivery_mode ?? "background");
		return args.delivery_mode === "foreground"
			? { ok: true, steps: [{ ok: true, expect: [{ check: 'element "Message to Alex Doe" is shown', ok: true }] }], observation: { ok: true, state: slack.onRead(sid(n++), 2) } }
			: { ok: false, steps: [{ code: "not_found", expect: [], index: 0, ok: false, phase: "expect", tool: "click", message: 'no element "Message to Alex Doe" in window 200; nearest: [102] AXRow "Alex Doe (active)" selected (checked for 7043 ms)' }], observation: { ok: true, state: slack.onRead(sid(n++), 1) } };
	};
	const step = { ...target, steps: [{ tool: "click", args: { element_index: 102 }, expect: [{ name: "Message to Alex Doe" }] }] };
	await execute("cua_get_window_state", target);
	const stepped = await execute("cua_run_steps", step);
	assert.deepEqual(modes, ["background", "foreground"]);
	assert.equal(stepped.isError, false);
	assert.match(textOf(stepped), /stopped at step 1 \(expect\)[\s\S]*expectation was not met and the window did not change[^\n]*step 1 was sent once more in the foreground[\s\S]*run_steps: 1\/1 steps ok/);
	modes.length = 0;
	idle = 100;
	clearSnapshots();
	await execute("cua_get_window_state", target);
	assert.match(textOf(await execute("cua_run_steps", step)), /not re-sent in the foreground because the user is using the keyboard or mouse/);
	assert.deepEqual(modes, ["background"]);
});

test("off-Space: a 0.76.7 no_change reply (tree_diff only) settles the input, but not against the pre-input read", async () => {
	process.env.PI_CUA_FOREGROUND = "never";
	const reads: object[] = [slack.offRead("s00000563", 1), slack.noChange("s00000564", "s00000563", 1, "off"), slack.noChange("s00000565", "s00000564", 1, "off")];
	replies.get_window_state = () => reads.shift();
	replies.click = () => slack.pressReply;
	await execute("cua_get_window_state", { ...target, query: "Alex" });
	const pressed = textOf(await execute("cua_click", { ...target, element_index: 113 }));
	assert.match(pressed, /Read 2 time\(s\) in this call[\s\S]*reconciled by two matching off-Space reads/);
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 3);
	await execute("cua_click", { ...target, element_index: 113 });
	assert.equal(requests.filter((r) => r.name === "click").at(-1)?.args.element_token, "s00000565:113");
	assert.equal(requests.filter((r) => r.name === "click").length, 2);
});

test("off-Space reads that never settle stop with guidance, never fail open, and an on-Space read ends the block", async () => {
	const off = (i: number) => {
		const read = slack.offRead(sid(0x600 + i), i);
		return i % 2 ? { ...read, tree_markdown: read.tree_markdown.replace("(active)", "(away)") } : read;
	};
	const reads: object[] = [off(0), off(1), off(2), off(3), off(4), slack.onRead(sid(0x605), 5)];
	replies.get_window_state = () => reads.shift();
	replies.click = () => slack.pressReply;
	await execute("cua_get_window_state", { ...target, query: "Alex" });
	const pressed = textOf(await execute("cua_click", { ...target, element_index: 113 }));
	assert.match(pressed, /Read 4 time\(s\) in this call; the click is still not reconciled[\s\S]*Stop: 4 reads of this off-Space window/);
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 5);
	const stopped = String((await execute("cua_click", { ...target, element_index: 113 })).details.error);
	assert.match(stopped, /Stop: 4 reads[\s\S]*Ask the user to bring the window forward[\s\S]*Do not route around this with the cua-driver CLI/);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal((await execute("cua_click", { ...target, element_index: 113 })).isError, true);
	assert.match(textOf(await execute("cua_get_window_state", { ...target, query: "Alex" })), /reconciled by an on-Space read/);
	assert.equal((await execute("cua_click", { ...target, element_index: 102 })).isError, false);
	assert.equal(requests.filter((r) => r.name === "click").length, 2);
});

test("since:latest is pinned to the extension's snapshot; a diff against another session's read keeps no indices", async () => {
	const reads: object[] = [slack.offRead("s00000563", 1), slack.noChange("s0000056f", "s0000056e", 1, "off")];
	replies.get_window_state = () => reads.shift();
	await execute("cua_get_window_state", target);
	const read = await execute("cua_get_window_state", { ...target, since: "latest" });
	assert.equal(lastRequest()?.args.since, "s00000563");
	assert.match(textOf(read), /against s0000056e, not the rows you last saw \(s00000563\)/);
	assert.match(String((await execute("cua_click", { ...target, element_index: 113 })).details.error), /Index 113 is not in live snapshot s0000056f/);
});

test("a run_steps observation that is a 0.76.7 no_change reply is remembered, not reported missing", async () => {
	const reads: object[] = [slack.onRead("s00000563", 1)];
	replies.get_window_state = () => reads.shift();
	await execute("cua_get_window_state", target);
	replies.run_steps = () => ({ ok: true, steps: [{ ok: true }], observation: { ok: true, state: slack.noChange("s00000570", "s00000563", 1, "on") } });
	const result = await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { element_index: 102 } }] });
	assert.doesNotMatch(textOf(result), /No observation was returned/);
	assert.match(textOf(result), /no change since s00000563/);
	assert.deepEqual(requests.at(-1)?.args.observe, { include_screenshot: false });
	await execute("cua_click", { ...target, element_index: 106 });
	assert.equal(lastRequest()?.args.element_token, "s00000570:106");
});

test("suspected_noop and partial typing block the next input with their own guidance", async () => {
	process.env.PI_CUA_FOREGROUND = "never";
	replies.click = () => ({ effect: "suspected_noop", escalation: { reason: "suspected_noop", target: "foreground" }, route: "accessibility" });
	await execute("cua_click", { ...target, element_index: 4 });
	assert.match(String((await execute("cua_click", { ...target, element_index: 4 })).details.error), /suspected_noop\)\. Do not repeat it/);
	assert.equal(requests.filter((r) => r.name === "click").length, 1);
	await execute("cua_get_window_state", target);
	replies.type_text = () => ({ code: "type_text_incomplete", delivered_chars: 259, effect: "partial", requested_chars: 260, retry_from_character: 259, retryable: true });
	await execute("cua_type_text", { ...target, element_index: 5, text: "x".repeat(260) });
	assert.match(String((await execute("cua_type_text", { ...target, element_index: 5, text: "x" })).details.error), /259 of 260 characters typed \(resume at character 259\)[^\n]*never resend the whole text/);
});

test("a composer gets one send until a later read shows it changed; Shift+Return is not a send", async () => {
	const composer = (value?: string) => `- [339] AXTextArea${value === undefined ? "" : ` = "${value}"`} (Message to Alex Doe) [actions=[press]]\n- [350] AXButton (Send now) [actions=[press]]`;
	currentTree = composer();
	await execute("cua_get_window_state", target);
	await execute("cua_type_text", { ...target, element_index: 339, text: "Hey Alex" });
	currentTree = composer("Hey Alex");
	await execute("cua_get_window_state", target);
	const send = { ...target, element_index: 339, key: "return" };
	assert.equal((await execute("cua_press_key", send)).isError, false);
	assert.match(String((await execute("cua_press_key", send)).details.error), /already made\. Read the window first/);
	await execute("cua_get_window_state", target);
	assert.match(String((await execute("cua_press_key", send)).details.error), /still holds the text that was sent/);
	assert.match(String((await execute("cua_click", { ...target, element_index: 350 })).details.error), /still holds the text/);
	assert.equal((await execute("cua_press_key", { ...send, modifiers: ["shift"] })).isError, false);
	assert.equal(requests.filter((r) => r.name === "press_key").length, 2);
	const twice = await execute("cua_run_steps", { ...target, steps: [{ tool: "press_key", args: { key: "return" } }, { tool: "press_key", args: { key: "return" } }] });
	assert.match(String(twice.details.error), /more than one step that can send/);
	currentTree = composer();
	await execute("cua_get_window_state", target);
	assert.equal((await execute("cua_press_key", send)).isError, false);
	requests.length = 0;
	for (const name of ["Send now", "Sen", "now", "message", "Delete message"]) {
		const byName = await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { role: "button", name } }] });
		assert.match(String(byName.details.error), /Never address those by name/);
	}
	const planned = await execute("cua_run_steps", { ...target, steps: [{ tool: "set_value", args: { role: "textarea", name: "Message to Alex Doe", value: "Hey Alex" } }, { tool: "press_key", args: { key: "return" } }] });
	assert.match(String(planned.details.error), /send cannot share a call with steps addressed by name/);
	assert.deepEqual(requests, []);
	clearSnapshots();
	currentTree = composer();
	await execute("cua_get_window_state", target);
	currentTree = composer("Hey Alex");
	assert.equal((await execute("cua_run_steps", { ...target, steps: [{ tool: "set_value", args: { role: "textarea", name: "Message to Alex Doe", value: "Hey Alex" } }] })).isError, false);
	assert.equal((await execute("cua_press_key", { ...target, key: "return" })).isError, false);
	assert.match(String((await execute("cua_press_key", { ...target, key: "return" })).details.error), /already made\. Read the window first/);
	clearSnapshots();
	currentTree = composer();
	await execute("cua_get_window_state", target);
	replies.run_steps = () => ({ ok: true, steps: [{ ok: true, message: 'Performed AXPress on [350] AXButton "Send now".' }], observation: { ok: true, state: snapshot() } });
	assert.match(textOf(await execute("cua_run_steps", { ...target, steps: [{ tool: "click", args: { role: "button", name: "Alex" } }] })), /acted on AXButton "Send now", a sensitive control/);
	assert.match(String((await execute("cua_click", { ...target, element_index: 339 })).details.error), /was not verified/);
});

test("concurrent identical reads join one in-flight AX walk and carry per-stage timings", async () => {
	let release!: () => void;
	holdRead = new Promise<void>((resolve) => { release = resolve; });
	const first = execute("cua_get_window_state", target);
	const second = execute("cua_get_window_state", target);
	// Let both callers subscribe while the single driver read is still pending.
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 1);
	release();
	const [a, b] = await Promise.all([first, second]);
	assert.equal(a.details.tree_markdown, b.details.tree_markdown);
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 1);
	const timings = a.details.timings_ms as { stages: Record<string, { count: number; ms: number }>; total_ms: number };
	assert.equal(timings.stages.rpc.count, 1);
	assert.equal(timings.stages["rpc.get_window_state"].count, 1);
	assert.equal(timings.stages.compact.count, 1);
	assert.ok(timings.total_ms >= 0);
	holdRead = undefined;
});

test("identical full AX text reuses parsing across rotated snapshot ids, but freshness and indices are renewed", async () => {
	holdRead = undefined;
	tokenSnapshots = true;
	const first = await execute("cua_get_window_state", target);
	assert.equal((first.details.timings_ms as { stages: Record<string, { count: number }> }).stages.parse?.count, 1);
	// The full text is identical, but the daemon issued a new snapshot id.
	const second = await execute("cua_get_window_state", target);
	assert.equal((second.details.timings_ms as { stages: Record<string, { count: number }> }).stages.parse, undefined);
	assert.equal(second.details.tree_markdown, first.details.tree_markdown);
	assert.notEqual(second.details.snapshot_id, first.details.snapshot_id);
	const stale = await execute("cua_click", { ...target, element_index: 4, snapshot_id: first.details.snapshot_id });
	assert.equal(stale.isError, true);
	assert.match(String(stale.details.error), /superseded \(live snapshot/);
	assert.equal((await execute("cua_click", { ...target, element_index: 4 })).isError, false);
	assert.equal(
		requests.filter(r => r.name === "click").at(-1)?.args.element_token,
		`${second.details.snapshot_id}:4`,
	);
});

test("changed full AX text reparses even if the driver reuses its snapshot id", async () => {
	tokenSnapshots = true;
	replies.get_window_state = () => ({ ...snapshot(), snapshot_id: "s000000aa" });
	const first = await execute("cua_get_window_state", target);
	currentTree = '[4] AXButton "Renamed"';
	const second = await execute("cua_get_window_state", target);
	assert.equal(second.details.snapshot_id, first.details.snapshot_id);
	assert.equal((second.details.timings_ms as { stages: Record<string, { count: number }> }).stages.parse?.count, 1);
	assert.match(textOf(second), /AXButton "Renamed"/);
	assert.doesNotMatch(textOf(second), /AXButton "Go"/);
});

test("bash calls to the raw cua-driver CLI are refused, except read-only diagnostics", async () => {
	const [handler] = handlers.get("tool_call")!;
	const bash = (command: string) => handler({ type: "tool_call", toolCallId: "t", toolName: "bash", input: { command } }, {});
	assert.equal((await bash(`cua-driver call click '{"element_token":"s00000571:113","session":"slackcli"}'`))?.block, true);
	assert.equal((await bash(`python3 - <<'EOF'\nsubprocess.run(["cua-driver","call",tool,json.dumps(args)])\nEOF`))?.block, true);
	assert.equal((await bash(`cua-driver call get_window_state '{"pid":1,"window_id":2}' > /tmp/x.json`))?.block, true);
	assert.equal(await bash(`cua-driver call list_windows '{"pid":10803}'`), undefined);
	assert.equal(await bash("cua-driver status && cua-driver describe click"), undefined);
	assert.equal(await bash("npm test"), undefined);
	assert.equal(await bash("cua-driver call --help"), undefined);
	assert.equal(await handler({ type: "tool_call", toolCallId: "t", toolName: "read", input: { path: "x" } }, {}), undefined);
});

test("the package skill is pi-cua-driver, and session start warns about cua-driver's own skill", async () => {
	const own = await readFile(join(process.cwd(), "skills", "pi-cua-driver", "SKILL.md"), "utf8");
	assert.match(own, /^---\nname: pi-cua-driver\n/);
	const shadow = join(dir, ".agents", "skills", "cua-driver");
	await mkdir(shadow, { recursive: true });
	await writeFile(join(shadow, "SKILL.md"), "---\nname: cua-driver\ndescription: Drive a native GUI app via the cua-driver CLI (default) or MCP server.\n---\n");
	const notes: string[] = [];
	try {
		for (const handler of handlers.get("session_start")!) {
			await handler({ type: "session_start", reason: "startup" }, { hasUI: true, cwd: dir, ui: { notify: (message: string) => notes.push(message) } });
		}
	} finally {
		await rm(join(dir, ".agents"), { recursive: true, force: true });
	}
	assert.ok(notes.some((note) => /\.agents\/skills\/cua-driver\/SKILL\.md is cua-driver's own skill.*\/skill:pi-cua-driver/.test(note)), notes.join("\n"));
});


// Keep last: it closes the mock daemon for the rest of the file.
async function withAndWithoutUpdates(setup: () => Promise<void>, name: string, args: object) {
	const tool = tools.get(name)!;
	assert.ok(Value.Check(tool.parameters, args));
	const runs = [];
	for (const listen of [true, false]) {
		clearSnapshots();
		await setup();
		requests.length = 0;
		const updates: string[] = [];
		const result = await tool.execute("test", args, undefined, listen ? (partial) => { updates.push(textOf(partial)); } : undefined, {});
		const { timings_ms: _timings, ...details } = result.details;
		runs.push({ updates, result, content: JSON.stringify(result.content), details: JSON.stringify(details), isError: result.isError, requests: JSON.stringify(requests) });
	}
	const [heard, silent] = runs;
	assert.equal(heard.content, silent.content);
	assert.equal(heard.details, silent.details);
	assert.equal(heard.isError, silent.isError);
	assert.equal(heard.requests, silent.requests);
	assert.deepEqual(silent.updates, []);
	return { updates: heard.updates, result: heard.result };
}

function assertInOrder(updates: string[], phases: string[]) {
	let at = -1;
	for (const update of updates) {
		const next = phases.indexOf(update, at + 1);
		assert.ok(next > at, `${JSON.stringify(update)} is not a later phase in ${JSON.stringify(updates)}`);
		at = next;
	}
}

test("X-run bug: a 3.2 s cua_launch_app and a 2.2 s cua_run_steps showed nothing until they returned", async () => {
	replyDelay = { launch_app: 300 };
	const { updates: launched, result: launch } = await withAndWithoutUpdates(async () => {}, "cua_launch_app", { name: "Test" });
	assert.equal(launch.details.window_id, 200);
	assertInOrder(launched, ["launching Test", "reading window"]);
	assert.equal(launched[0], "launching Test");

	replyDelay = { run_steps: 300 };
	const steps = [{ tool: "set_value", args: { element_index: 5, value: "draft-secret" } }, { tool: "click", args: { element_index: 4 } }];
	const { updates: ran, result: stepsResult } = await withAndWithoutUpdates(async () => { await execute("cua_get_accessibility_tree", target); }, "cua_run_steps", { ...target, steps });
	assert.match(textOf(stepsResult), /^run_steps: 1\/2 steps ok/);
	assert.equal(ran[0], "driver running 2 steps: set value Café, click Go");
	assert.ok(ran.every((update) => !update.includes("draft-secret")));
});

test("the X-run silent pause, in a slow cua_batch: each step shows in order, never a typed value, and the result is unchanged", async () => {
	const phases = ["step 1/3: click Go", "step 2/3: set value Café", "step 3/3: press key return"];
	const read = async () => { await execute("cua_get_accessibility_tree", target); };
	const { updates: slow, result: slowResult } = await withAndWithoutUpdates(read, "cua_batch", { ...batch, delay_ms: 300 });
	assert.equal(textOf(slowResult), "Completed 3 actions.");
	assertInOrder(slow, phases);
	assert.ok(slow.length >= 2, JSON.stringify(slow));
	assert.ok(slow.every((update) => !update.includes("hello")));
	const { updates: fast, result: fastResult } = await withAndWithoutUpdates(read, "cua_batch", batch);
	assert.equal(textOf(fastResult), "Completed 3 actions.");
	assert.ok(fast.length <= 1, JSON.stringify(fast));
});

test("the X-run silent pause, in a cua_execute_goal waiting on Zen: that phase shows, never the field value, and the result is unchanged", async () => {
	const allow = [
		{ action: "press", target: { role: "AXLink", title: "Settings" } },
		{ action: "press", target: { role: "AXTab", title: "General" } },
		{ action: "set_value", target: { role: "AXTextField", label: "City" }, value: "Oslo" },
	];
	const done = { target: { role: "AXStaticText" }, value: "Saved Oslo" };
	process.env.OPENCODE_API_KEY = "opencode-key";
	zenReply = () => ({ usage: { cost: 0, opencode: { billing_source: "free" } }, answers: { pick: { type: "choice", choice: "a2", confidence: 1, probabilities: { a0: 0, a1: 0, a2: 1, none: 0 } } } });
	afterAction = () => { currentTree = '[10] AXStaticText = "Saved Oslo"'; };
	replyDelay = { get_window_state: 200, set_value: 300 };
	const zenFetch = globalThis.fetch;
	globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
		await new Promise((resolve) => setTimeout(resolve, 300));
		return zenFetch(...args);
	}) as typeof fetch;
	try {
		const { updates, result } = await withAndWithoutUpdates(async () => {
			currentTree = '[3] AXLink "Settings"\n[8] AXTab "General"\n[9] AXTextField (City) = ""';
		}, "cua_execute_goal", { ...target, goal: "Finish the form now", allow, done });
		assertInOrder(updates, ["reading window", "step 1: asking Zen to choose", "step 1: re-reading window", "step 1: set City", "step 1: reading window"]);
		assert.equal(result.details.status, "done", textOf(result));
		assert.ok(updates.includes("step 1: asking Zen to choose"), JSON.stringify(updates));
		assert.ok(updates.includes("step 1: set City"), JSON.stringify(updates));
		assert.ok(updates.every((update) => !update.includes("Oslo")));
		assert.equal(zen.length, 2);
	} finally {
		globalThis.fetch = zenFetch;
	}
});

const originalFrame = { x: 60, y: 80, width: 800, height: 600 };
const agentArea = { display_id: 42, x: -1920, y: 0, width: 1920, height: 1080 };

function agentFrames(effect: string, after: object | undefined, returned: object | undefined = originalFrame) {
	let phase = "initial";
	replies.agent_display = ({ action }) => {
		if (action === "remove") phase = "return";
		return action === "list" ? { displays: [agentArea] } : agentArea;
	};
	replies.set_window_frame = () => {
		phase = "moved";
		return { effect };
	};
	replies.list_windows = () => ({ windows: [{ ...target, bounds: phase === "moved" ? after : phase === "return" ? returned : originalFrame }] });
}

test("agent screen trusts confirmed placement and checks the original frame after removal", async () => {
	agentFrames("confirmed", undefined);
	const moved = await execute("cua_agent_screen", { action: "move", ...target });
	assert.equal(moved.details.effect, "confirmed");
	assert.equal(requests.filter(({ name }) => name === "list_windows").length, 1);
	const closed = await execute("cua_agent_screen", { action: "close" });
	assert.match(textOf(closed), /original bounds/);
	assert.equal(closed.details.open, false);
	assert.deepEqual(requests.slice(-2).map(({ name }) => name), ["agent_display", "list_windows"]);
});

test("agent screen confirms an inconclusive resize when actual bounds are on the virtual display", async () => {
	agentFrames("unverifiable", { ...originalFrame, width: 820, x: -1850, y: 24 });
	const moved = await execute("cua_agent_screen", { action: "move", ...target });
	assert.equal(moved.details.effect, "confirmed");
	assert.equal(requests.filter(({ name }) => name === "list_windows").length, 2);
});

test("agent screen never claims an unverified move or a return to different bounds", async () => {
	agentFrames("unverifiable", originalFrame, { ...originalFrame, x: 90 });
	const moved = await execute("cua_agent_screen", { action: "move", ...target });
	assert.equal(moved.isError, true);
	assert.equal(moved.details.effect, "unverifiable");
	assert.equal(moved.details.open, true);
	await execute("cua_agent_screen", { action: "move", ...target });
	assert.equal(requests.filter(({ name }) => name === "set_window_frame").length, 1);
	const closed = await execute("cua_agent_screen", { action: "close" });
	assert.equal(closed.isError, true);
	assert.equal(closed.details.open, false);
	assert.deepEqual(closed.details.unverified_windows, [target]);
});

test("agent screen preserves the first frame when asked to move an already parked window", async () => {
	agentFrames("confirmed", { ...originalFrame, x: -1850, y: 24 });
	await execute("cua_agent_screen", { action: "move", ...target });
	await execute("cua_agent_screen", { action: "move", ...target });
	assert.equal(requests.filter(({ name }) => name === "set_window_frame").length, 1);
	const closed = await execute("cua_agent_screen", { action: "close" });
	assert.equal(closed.isError, undefined);
});

test("CLI fallback sends an explicit object if the socket is unavailable", async () => {
	closeDaemonConnection();
	server.close();
	await once(server, "close");
	const result = await callTool("get_screen_size", {});
	assert.equal(result.details.fallback, true);
	assert.equal(await readFile(join(dir, "calls"), "utf8"), "call get_screen_size {} --compact\n");
});

test("CLI fallback on 0.76.7 drops the flags it rejects and keeps AX reads screenshot-free", async () => {
	await writeFile(join(dir, "modern"), "");
	resetCliProbes();
	await writeFile(join(dir, "calls"), "");
	const result = await execute("cua_get_accessibility_tree", target);
	assert.equal(await readFile(join(dir, "calls"), "utf8"), `call get_window_state {"pid":100,"window_id":200,"capture_mode":"ax","include_screenshot":false}\n`);
	assert.deepEqual(result.content.map(({ type }) => type), ["text"]);
	assert.equal(result.details.screenshot_png_b64, undefined);
	assert.match(textOf(result), /\[4\] AXButton \(Go\)/);
});
