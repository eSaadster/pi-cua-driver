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
import { callTool, getDaemonStatus, type CuaResult } from "../src/client.js";
import { closeDaemonConnection } from "../src/daemon.js";

const dir = await mkdtemp("/tmp/pi-cua-test-");
const path = join(dir, "driver.sock");
const cli = join(dir, "cua-driver");
interface TestTool {
	name: string;
	parameters: TSchema;
	execute(id: string, args: object, signal: AbortSignal | undefined, update: undefined, ctx: object): Promise<CuaResult>;
}
const tools = new Map<string, TestTool>();
const commands = new Map<string, (args: string, ctx: object) => Promise<void>>();
const originalHome = process.env.HOME;
const tree = '- [4] AXButton "Go" [id=go actions=[press]]\n- [5] AXTextField "Café" (Search) [actions=[press]]';
let currentTree = tree;
let currentPid = 100;
let currentWindow = 200;
let recordingDir: string | undefined;
let config: Record<string, unknown> = {};
const setupRequests: Array<{ name: string; args: Record<string, unknown> }> = [];
const requests: Array<{ method: string; name: string; args: Record<string, unknown> }> = [];
let connections = 0;
let failAt = 0;
const server = createServer((socket) => {
	connections++;
	createInterface({ input: socket }).on("line", (line) => {
		const request = JSON.parse(line);
		const setup = ["set_agent_cursor_enabled", "get_config", "set_config"].includes(request.name);
		if (setup) setupRequests.push(request);
		else requests.push(request);
		if (request.name === "lost_reply") return socket.destroy();
		if (request.name === "timeout") return;
		if (request.name === "driver_error" || request.args.window_id === 404) {
			return socket.write('{"ok":false,"error":"bad request"}\n');
		}
		const failed = !setup && requests.length === failAt;
		if (request.name === "start_recording") recordingDir = request.args.output_dir;
		if (request.name === "stop_recording") recordingDir = undefined;
		const windows = [{ pid: currentPid, window_id: currentWindow, title: "Form" }];
		const responses: Record<string, unknown> = {
			get_config: config,
			get_recording_state: { enabled: !!recordingDir, output_dir: recordingDir },
			get_accessibility_tree: { apps: [{ bundle_id: "test.app", pid: currentPid }] },
			launch_app: { pid: currentPid, windows: request.args.name === "Cold" ? [] : [{ window_id: 2, title: "", z_index: 99 }, ...windows] },
			list_windows: { windows },
			get_window_state: { tree_markdown: currentTree },
		};
		const ax = request.name === "get_window_state";
		const result = {
			isError: failed,
			content: [{ type: "text", text: failed ? "AX write failed" : ax ? currentTree : "OK" }],
			structuredContent: responses[request.name] ?? { name: request.name },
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
	process.env.CUADRIVER_PATH = cli;
	await writeFile(cli, `#!/bin/sh
if [ "$1" = status ]; then
  echo 'Cua Driver daemon is running'
  echo '  socket: ${path}'
else
  echo "$@" >> '${dir}/calls'
  echo '{"fallback":true}'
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
		on() {},
	} as unknown as ExtensionAPI);
});

beforeEach(() => {
	requests.length = 0;
	setupRequests.length = 0;
	currentPid = 100;
	currentWindow = 200;
	currentTree = tree;
	config = {};
	failAt = 0;
});

after(async () => {
	process.env.HOME = originalHome;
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
	assert.deepEqual(result.details, { completed: 3 });
	assert.equal(connections, 1);
	assert.deepEqual(setupRequests.map(({ name, args }) => [name, args]), [
		["set_agent_cursor_enabled", { enabled: false, cursor_id: "default" }], ["get_config", {}],
	]);
	assert.deepEqual(requests, [
		{ method: "call", name: "click", args: { ...target, element_index: 4 } },
		{ method: "call", name: "set_value", args: { ...target, element_index: 5, value: "hello" } },
		{ method: "call", name: "press_key", args: { pid: 100, key: "return" } },
	]);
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
	assert.deepEqual(requests.map((r) => r.name), ["get_window_state"]);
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
		{ pid: 101, window_id: 201, element_index: 65, value: "New York" },
		{ pid: 101, window_id: 201, element_index: 64 },
	]);
	assert.equal(requests.filter((r) => r.name === "get_window_state").length, 2);
	assert.equal(requests.filter((r) => r.name === "get_accessibility_tree").length, 1);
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

test("query returns only matching controls and does not expose unpruned raw text", async () => {
	const result = await execute("cua_get_accessibility_tree", { ...target, query: "Search" });
	assert.equal(requests[0].args.query, "Search");
	assert.equal(result.details.tree_markdown, '[5] AXTextField "Café" (Search)');
	assert.doesNotMatch(JSON.stringify(result), /AXButton|actions=/);
});

test("recording rejects switching ownership and refuses to save unnamed targets", async () => {
	const path = join(dir, "unnamed");
	await execute("cua_set_recording", { enabled: true, output_dir: path });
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
		["replay_trajectory", { dir: path, delay_ms: 0, stop_on_error: true }],
	]);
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

test("CLI fallback sends an explicit object if the socket is unavailable", async () => {
	closeDaemonConnection();
	server.close();
	await once(server, "close");
	const result = await callTool("get_screen_size", {});
	assert.equal(result.details.fallback, true);
	assert.equal(await readFile(join(dir, "calls"), "utf8"), "call get_screen_size {} --compact\n");
});
