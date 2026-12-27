import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { callTool, resetCliProbes } from "../src/client.js";
import { callDaemon, closeDaemonConnection } from "../src/daemon.js";
import { DEFAULT_SESSION, isModernVersion, modernizeCall } from "../src/protocol.js";

const dirs: string[] = [];
after(async () => {
	closeDaemonConnection();
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

test("driver version gate starts at 0.86.0", () => {
	assert.equal(isModernVersion("0.81.1"), false);
	assert.equal(isModernVersion("0.76.7"), false);
	assert.equal(isModernVersion(undefined), false);
	assert.equal(isModernVersion("garbage"), false);
	assert.equal(isModernVersion("0.86.0"), true);
	assert.equal(isModernVersion("0.86.0-rc1"), true);
	assert.equal(isModernVersion("0.87.0"), true);
	assert.equal(isModernVersion("1.0.0"), true);
});

test("0.86 calls are translated without changing the Pi tool contract", () => {
	assert.deepEqual(modernizeCall("right_click", { pid: 1, element_token: "s00000001:4" }), {
		name: "click", args: { pid: 1, element_token: "s00000001:4", button: "right" },
	});
	assert.deepEqual(modernizeCall("double_click", { pid: 1, element_token: "s00000001:4" }), {
		name: "click", args: { pid: 1, element_token: "s00000001:4", count: 2 },
	});
	assert.deepEqual(modernizeCall("hotkey", { pid: 1, keys: ["cmd", "shift", "4"], window_id: 2 }), {
		name: "press_key", args: { pid: 1, window_id: 2, key: "4", modifiers: ["cmd", "shift"] },
	});
	assert.deepEqual(modernizeCall("scroll", { pid: 1, direction: "down" }).args, { pid: 1, direction: "down", by: "page", amount: 1 });

	assert.deepEqual(modernizeCall("get_window_state", { pid: 1, window_id: 2, capture_mode: "ax" }).args,
		{ pid: 1, window_id: 2, include_screenshot: false });
	assert.deepEqual(modernizeCall("get_window_state", { pid: 1, window_id: 2, capture_mode: "som" }).args,
		{ pid: 1, window_id: 2, include_screenshot: true });
	assert.deepEqual(modernizeCall("get_window_state", { pid: 1, window_id: 2, capture_mode: "vision", screenshot_out_file: "/tmp/a.png" }).args,
		{ pid: 1, window_id: 2, screenshot_out_file: "/tmp/a.png", include_accessibility_tree: false, include_screenshot: true });
	// A screenshot read already written in the new shape must keep its capture.
	assert.deepEqual(modernizeCall("get_window_state", { pid: 1, window_id: 2, include_accessibility_tree: false, session: "x" }).args,
		{ pid: 1, window_id: 2, include_accessibility_tree: false, session: "x" });

	const queued = modernizeCall("run_steps", {
		pid: 1, window_id: 2,
		steps: [
			{ tool: "double_click", args: { element_token: "s00000001:4" }, expect: [{ role: "button", name: "Next" }] },
			{ tool: "right_click", args: { element_token: "s00000001:5" } },
			{ tool: "hotkey", args: { keys: ["cmd", "c"] } },
			{ tool: "scroll", args: { direction: "down" } },
		],
		observe: { include_screenshot: false },
	});
	assert.deepEqual(queued.args.observe, { include_screenshot: false, since: null });
	const steps = queued.args.steps as Array<{ tool: string; args: Record<string, unknown>; expect?: unknown }>;
	assert.deepEqual(steps.map((step) => [step.tool, step.args.button, step.args.count, step.args.key, step.args.modifiers, step.args.by, step.args.amount]), [
		["click", undefined, 2, undefined, undefined, undefined, undefined],
		["click", "right", undefined, undefined, undefined, undefined, undefined],
		["press_key", undefined, undefined, "c", ["cmd"], undefined, undefined],
		["scroll", undefined, undefined, undefined, undefined, "page", 1],
	]);
	assert.deepEqual(steps[0].expect, [{ role: "button", name: "Next" }]);
	assert.equal((modernizeCall("run_steps", { steps: [{ tool: "click", args: {} }], observe: { since: "s00000001", include_screenshot: false } }).args.observe as Record<string, unknown>).since, "s00000001");

	assert.deepEqual(modernizeCall("set_agent_cursor_enabled", { enabled: false, cursor_id: "default" }), { name: "set_agent_cursor", args: { enabled: false } });
	assert.deepEqual(modernizeCall("set_agent_cursor_motion", { cursor_id: "default", spring: 0.5, glide_duration_ms: 100 }), { name: "set_agent_cursor", args: { motion: { spring: 0.5, glide_duration_ms: 100 } } });
	assert.deepEqual(modernizeCall("get_agent_cursor_state", { cursor_id: "default" }), { name: "get_agent_cursor_state", args: {} });
});

test("a 0.86 daemon uses one warm session, serialized, with translated wire calls", async () => {
	const dir = await mkdtemp("/tmp/pi-cua-modern-");
	dirs.push(dir);
	const sock = join(dir, "d.sock");
	let connections = 0;
	let active = 0;
	let maxActive = 0;
	const setup: Array<{ name: string; args: Record<string, unknown> }> = [];
	const sent: Array<{ name: string; args: Record<string, unknown> }> = [];
	let seq = 0;
	const server = createServer((socket) => {
		connections++;
		createInterface({ input: socket }).on("line", async (line) => {
			const { name, args } = JSON.parse(line);
			const modernSetup = ["set_agent_cursor_enabled", "set_agent_cursor", "get_config", "set_config"].includes(name);
			if (modernSetup) setup.push({ name, args });
			if (name === "set_agent_cursor_enabled") return socket.write(JSON.stringify({ ok: false, error: "Unknown tool: set_agent_cursor_enabled", exit_code: 64 }) + "\n");
			if (name === "set_agent_cursor") return socket.write(JSON.stringify({ ok: true, result: { content: [{ type: "text", text: "OK" }], structuredContent: { enabled: args.enabled ?? false, session: args.session } } }) + "\n");
			if (name === "get_config") return socket.write(JSON.stringify({ ok: true, result: { content: [{ type: "text", text: "config" }], structuredContent: { version: "0.86.0", get_window_state: { max_elements: 250 }, agent_cursor: { enabled: false } } } }) + "\n");
			active++;
			maxActive = Math.max(maxActive, active);
			sent.push({ name, args });
			if (name === "slow") await new Promise((resolve) => setTimeout(resolve, 25));
			const structured = name === "get_window_state"
				? { pid: args.pid, window_id: args.window_id, snapshot_id: `s${(++seq).toString(16).padStart(8, "0")}`, ui_tree_revision: seq, tree_markdown: '- [4] AXButton "Next"' }
				: name === "get_cursor_position" ? undefined : { ok: true };
			active--;
			if (name === "get_cursor_position") return socket.write(JSON.stringify({ ok: false, error: "Unknown tool: get_cursor_position", exit_code: 64 }) + "\n");
			socket.write(JSON.stringify({ ok: true, result: { content: [{ type: "text", text: "OK" }], structuredContent: structured } }) + "\n");
		});
	});
	server.listen(sock);
	await once(server, "listening");

	try {
		const first = await callDaemon(sock, "get_window_state", { pid: 1, window_id: 2, capture_mode: "ax" });
		assert.equal((first as { structuredContent: { tree_markdown: string } }).structuredContent.tree_markdown, '- [4] AXButton "Next"');
		assert.deepEqual(setup.map(({ name, args }) => [name, args]), [
			["set_agent_cursor_enabled", { enabled: false, cursor_id: "default" }],
			["set_agent_cursor", { enabled: false, session: DEFAULT_SESSION }],
			["get_config", {}],
		]);
		assert.deepEqual(sent[0], { name: "get_window_state", args: { pid: 1, window_id: 2, include_screenshot: false, session: DEFAULT_SESSION } });

		// Two logical calls share the same socket and session, one at a time.
		const slow = callDaemon(sock, "slow", {});
		const fast = callDaemon(sock, "double_click", { pid: 1, window_id: 2, element_token: "s00000001:4" });
		await Promise.all([slow, fast]);
		assert.equal(connections, 1);
		assert.equal(maxActive, 1);
		assert.deepEqual(sent.slice(1), [
			{ name: "slow", args: { session: DEFAULT_SESSION } },
			{ name: "click", args: { pid: 1, window_id: 2, element_token: "s00000001:4", count: 2, session: DEFAULT_SESSION } },
		]);

		await callDaemon(sock, "hotkey", { pid: 1, window_id: 2, keys: ["cmd", "c"] });
		assert.deepEqual(sent.at(-1), { name: "press_key", args: { pid: 1, window_id: 2, key: "c", modifiers: ["cmd"], session: DEFAULT_SESSION } });
		await callDaemon(sock, "run_steps", { pid: 1, window_id: 2, steps: [{ tool: "hotkey", args: { keys: ["cmd", "a"] } }], observe: {} });
		assert.deepEqual(sent.at(-1)?.args.observe, { since: null });
		assert.deepEqual((sent.at(-1)?.args.steps as Array<{ tool: string; args: Record<string, unknown> }>).map((step) => [step.tool, step.args]), [["press_key", { key: "a", modifiers: ["cmd"] }]]);

		// A daemon-level refusal (retired utility tool) is a tool error result
		// the model can act on; the warm connection survives for the next call.
		const refused = await callDaemon(sock, "get_cursor_position", {});
		assert.deepEqual((refused as { structuredContent: unknown }).structuredContent, { error: "Unknown tool: get_cursor_position", status: "refused" });
		await callDaemon(sock, "after", {});
		assert.equal(connections, 1);
	} finally {
		closeDaemonConnection();
		server.close();
		await once(server, "close");
	}
});

test("CLI fallback on 0.86 translates calls and turns a refusal exit into a tool error", async () => {
	const dir = await mkdtemp("/tmp/pi-cua-modern-cli-");
	dirs.push(dir);
	const cli = join(dir, "driver");
	const log = join(dir, "requests");
	await writeFile(log, "");
	await writeFile(cli, `#!/bin/sh
if [ "$1" = status ]; then echo 'not running'; exit 0; fi
if [ "$1" = "call" ] && [ "$2" = "--help" ]; then echo 'Options: --text --socket <string> --screenshot-out-file <path>'; exit 0; fi
if [ "$1" = "call" ] && [ "$2" = "get_config" ]; then printf '%s\\n' '{"version":"0.86.0","get_window_state":{"max_elements":250}}'; exit 0; fi
echo "$@" >> '${log}'
if [ "$2" = "gone" ]; then printf '%s\\n' '{"code":"window_id_not_found","message":"no such window"}'; exit 1; fi
if [ "$2" = "shot" ]; then printf '%s\\n' '{"screenshot_png_b64":"AA==","screenshot_mime_type":"image/png","screenshot_width":1,"window_id":2}'; exit 0; fi
printf '%s\\n' '{"pid":1,"window_id":2,"capture_mode":"ax"}'; exit 0
`, { mode: 0o700 });
	process.env.CUADRIVER_PATH = cli;
	delete process.env.CUADRIVER_SOCKET;
	resetCliProbes();
	closeDaemonConnection();

	const keyed = await callTool("hotkey", { pid: 1, window_id: 2, keys: ["cmd", "c"] });
	assert.equal(keyed.isError, false);
	const shot = await callTool("get_window_state", { pid: 1, window_id: 2, capture_mode: "ax", screenshot_out_file: "/tmp/a.png" }, { raw: true });
	assert.equal(shot.isError, false);
	const gone = await callTool("gone", { pid: 1, window_id: 2 });
	assert.equal(gone.isError, true);
	assert.match(String(gone.details.message), /no such window/);
	const image = await callTool("shot", { pid: 1, window_id: 2 }, { raw: true });
	assert.deepEqual(image.content.map((part) => part.type), ["image", "text"]);
	assert.equal(image.content[0].type === "image" ? image.content[0].data : "", "AA==");

	const lines = (await readFile(log, "utf8")).trim().split("\n");
	assert.equal(lines.length, 4);
	assert.equal(lines[0], `call press_key {"pid":1,"window_id":2,"key":"c","modifiers":["cmd"]}`);
	assert.equal(lines[1], `call get_window_state {"pid":1,"window_id":2,"screenshot_out_file":"/tmp/a.png","include_screenshot":false}`);
	assert.equal(lines[2], `call gone {"pid":1,"window_id":2}`);
	assert.equal(lines[3], `call shot {"pid":1,"window_id":2}`);
});
