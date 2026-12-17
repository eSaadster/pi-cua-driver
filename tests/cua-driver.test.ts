import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const requests: Array<{ method: string; name: string; args: Record<string, unknown> }> = [];
let connections = 0;
let failAt = 0;
const server = createServer((socket) => {
	connections++;
	createInterface({ input: socket }).on("line", (line) => {
		const request = JSON.parse(line);
		requests.push(request);
		if (request.name === "lost_reply") return socket.destroy();
		if (request.name === "timeout") return;
		if (request.name === "driver_error" || request.args.window_id === 404) {
			return socket.write('{"ok":false,"error":"bad request"}\n');
		}
		const failed = requests.length === failAt;
		const ax = request.name === "get_window_state";
		const result = {
			isError: failed,
			content: [{ type: "text", text: failed ? "AX write failed" : ax ? "[5] Café" : "OK" }],
			structuredContent: ax ? { tree_markdown: "[5] Café" } : { name: request.name },
		};
		const response = Buffer.from(JSON.stringify({ ok: true, result }) + "\n");
		// Split a UTF-8 character across reads, including a separate frame terminator.
		const split = ax ? response.indexOf("é") + 1 : 10;
		socket.write(response.subarray(0, split));
		setImmediate(() => socket.write(response.subarray(split)));
	});
});

before(async () => {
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
		registerCommand() {}, on() {},
	} as unknown as ExtensionAPI);
});

beforeEach(() => {
	requests.length = 0;
	failAt = 0;
});

after(async () => {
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
	assert.equal(result.details.tree_markdown, "[5] Café");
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

test("AX, recording and replay map to native RPC fields", async () => {
	await execute("cua_get_accessibility_tree", target);
	await execute("cua_get_window_state", { ...target, mode: "ax" });
	await execute("cua_set_recording", { enabled: true, output_dir: dir });
	await execute("cua_set_recording", { enabled: false });
	await execute("cua_replay_trajectory", { path: dir });
	assert.deepEqual(requests.map(({ name, args }) => [name, args]), [
		["get_window_state", { ...target, capture_mode: "ax" }],
		["get_window_state", { ...target, capture_mode: "ax" }],
		["start_recording", { output_dir: dir, record_video: false }],
		["stop_recording", {}],
		["replay_trajectory", { dir, delay_ms: 0, stop_on_error: true }],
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
