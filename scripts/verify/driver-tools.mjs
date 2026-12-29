import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

const dist = resolve(process.argv[2] ?? "dist");
const dir = await mkdtemp("/tmp/pi-cua-tools-");
const sock = join(dir, "d.sock");
const cli = join(dir, "cua-driver");
await writeFile(cli, `#!/bin/sh\nif [ "$1" = status ]; then echo 'running'; echo '  socket: ${sock}'; else echo '{}'; fi\n`, { mode: 0o700 });
process.env.CUADRIVER_PATH = cli;
process.env.HOME = dir;
let handlers = {}, sent = [], seq = 0;
const state = (tree, extra = {}) => ({ pid: 1, window_id: 2, snapshot_id: `s${(++seq).toString(16).padStart(8, "0")}`, tree_markdown: tree, ...extra });
const setup = new Set(["set_agent_cursor_enabled", "get_config", "set_config"]);
const server = createServer((socket) => createInterface({ input: socket }).on("line", (line) => {
	const { name, args } = JSON.parse(line);
	if (!setup.has(name)) sent.push({ name, args });
	const got = setup.has(name) ? {} : handlers[name]?.(args);
	const result = got === undefined ? { isError: true, content: [{ type: "text", text: `unknown tool: ${name}` }], structuredContent: {} }
		: { isError: !!got.isError, content: [{ type: "text", text: got.text ?? "OK" }], structuredContent: got };
	socket.write(JSON.stringify({ ok: true, result }) + "\n");
}));
server.listen(sock);
await once(server, "listening");
const tools = new Map();
const { default: extension } = await import(pathToFileURL(join(dist, "extensions/cua-driver.js")));
const { setIdleProbe } = await import(pathToFileURL(join(dist, "src/escalate.js")));
const { clearSnapshots } = await import(pathToFileURL(join(dist, "src/windows.js")));
extension({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {}, on() {} });
const run = (name, args) => tools.get(name).execute("t", args, undefined, undefined, {});
const textOf = (result) => result.content.map((part) => part.text ?? "").join("\n");
const target = { pid: 1, window_id: 2 };
const window = { pid: 1, window_id: 2, title: "Page", bounds: { x: 0, y: 0, width: 3000, height: 700 } };
const report = {};
async function scenario(name, check) {
	handlers = { get_window_state: () => state('- [4] AXButton "Next"'), list_windows: () => ({ windows: [window] }) };
	sent = [];
	clearSnapshots();
	setIdleProbe(async () => 60_000);
	delete process.env.PI_CUA_FOREGROUND;
	try {
		report[name] = await check() ?? "ok";
	} catch (error) {
		report[name] = `FAILED: ${error.message.split("\n")[0]}`;
		process.exitCode = 1;
	}
}

await scenario("a truncated read says so", async () => {
	handlers.get_window_state = () => state('- [4] AXButton "Next"', { truncated: true });
	assert.match(textOf(await run("cua_get_accessibility_tree", target)), /stopped before the end/);
	handlers.get_window_state = () => state('- [4] AXButton "Next"', { truncated: false });
	assert.doesNotMatch(textOf(await run("cua_get_accessibility_tree", target)), /stopped before the end/);
	handlers.launch_app = () => ({ pid: 1, windows: [window] });
	handlers.get_window_state = () => state('- [4] AXButton "Next"', { truncated: true });
	assert.match(textOf(await run("cua_launch_app", { name: "Test" })), /stopped before the end/);
});

await scenario("replay works on a driver without the removed tools", async () => {
	handlers.list_apps = () => ({ apps: [{ pid: 1, bundle_id: "a.b" }, { pid: 0, bundle_id: "c.d" }] });
	handlers.click = () => ({ effect: "confirmed" });
	handlers.press_key = () => ({ effect: "confirmed" });
	const path = join(dir, "skill");
	await mkdir(join(path, "turn-00001"), { recursive: true });
	await writeFile(join(path, "skill.json"), JSON.stringify({ version: 1, steps: [{ tool: "cua_click", bundle_id: "a.b", window_title: "Page", selector: { role: "AXButton", title: "Next" }, args: {} }] }));
	await writeFile(join(path, "turn-00001", "action.json"), JSON.stringify({ tool: "press_key", arguments: { pid: 1, key: "tab" } }));
	assert.equal((await run("cua_replay_trajectory", { path })).details.completed, 1);
	const legacy = await run("cua_replay_trajectory", { path, legacy: true });
	assert.ok(!legacy.isError, textOf(legacy));
	assert.equal(sent.at(-1).name, "press_key");
});

const chrome = (address, page) => `- [1] AXWindow "w"\n  - [2] AXTextField (Address) = "${address}"${page === undefined ? "" : `\n  - [3] AXWebArea${page}`}`;
const phases = { loaded: chrome("example.com/a", '\n    - [9] AXLink "Result"'), old: chrome("old.org", '\n    - [9] AXLink "Old page"'), blank: chrome("example.com/a", ""), none: chrome("example.com/a") };
for (const [name, first, readyAt, expected] of [["already loaded", "loaded", 0, /Result/], ["old page showing", "old", 400, /Result/], ["blank page", "blank", 600, /Result/], ["no web area yet", "none", 700, /Result/], ["redirected elsewhere", "old", Infinity, /Old page/], ["never loads", "blank", Infinity, /still loading/]]) {
	await scenario(`page wait: ${name}`, async () => {
		const started = performance.now();
		handlers.launch_app = () => ({ pid: 1, windows: [window] });
		handlers.get_window_state = () => state(performance.now() - started >= readyAt ? phases.loaded : phases[first]);
		const body = textOf(await run("cua_launch_app", { name: "Browser", urls: ["https://www.example.com/a"] }));
		const ms = Math.round(performance.now() - started);
		assert.match(body, expected);
		return { ms, page_ready_ms: Number.isFinite(readyAt) ? readyAt : null, reads: sent.filter((call) => call.name === "get_window_state").length };
	});
}

await scenario("menu: idle user gets the command and the tree", async () => {
	handlers.invoke_menu = () => ({ effect: "unverifiable" });
	const result = await run("cua_invoke_menu", { ...target, path: ["File", "New Tab"] });
	assert.match(textOf(result), /AXButton "Next"/);
	assert.deepEqual(sent.map((call) => call.name), ["invoke_menu", "get_window_state"]);
});
await scenario("menu: a busy user, policy never and sends are refused before dispatch", async () => {
	process.env.PI_CUA_FOREGROUND = "never";
	assert.ok((await run("cua_invoke_menu", { ...target, path: ["File", "New Tab"] })).isError);
	delete process.env.PI_CUA_FOREGROUND;
	assert.ok((await run("cua_invoke_menu", { ...target, path: ["Message", "Send"] })).isError);
	setIdleProbe(async () => 0);
	assert.ok((await run("cua_invoke_menu", { ...target, path: ["File", "New Tab"] })).isError);
	assert.equal(sent.length, 0);
});

await scenario("find text: centre point and capture reach the click", async () => {
	handlers.get_window_state = (args) => args.include_accessibility_tree === false ? { capture_id: "cap-1" } : state('- [4] AXButton "Next"');
	handlers.parse_visual_regions = () => ({ regions: [{ kind: "text", text: "Play", bounds: { x: 10, y: 20, width: 41, height: 11 } }, { kind: "text", text: "Stop", bounds: { x: 0, y: 0, width: 4, height: 4 } }] });
	handlers.click = () => ({ effect: "confirmed" });
	const found = await run("cua_find_text", { ...target, query: "play" });
	assert.deepEqual(found.details.regions, [{ text: "Play", x: 30, y: 25 }]);
	const { capture_id, session } = found.details;
	await run("cua_click", { ...target, x: 30, y: 25, capture_id, session });
	assert.deepEqual([sent[0].args.session, sent[1].args.session, sent[2].args.session, sent[2].args.capture_id], [session, session, session, "cap-1"]);
	handlers.parse_visual_regions = () => ({ isError: true, code: "not_installed", text: "extension absent" });
	assert.match(textOf(await run("cua_find_text", target)), /perception extension/);
});

await scenario("agent screen: fits the window, reuses one display and cleans up", async () => {
	const displays = [];
	const framesByWindow = new Map();
	const sibling = { ...window, window_id: 3 };
	let looks = 0;
	handlers.list_windows = () => ({ windows: [window, sibling].map((w) => ({ ...w, bounds: framesByWindow.get(w.window_id) ?? w.bounds })) });
	handlers.agent_display = ({ action, display_id, width, height }) => {
		if (action === "create") { displays.push({ display_id: 7, x: 4000, y: 0, width: width ?? 1, height: height ?? 1 }); return { ...displays[0], x: 9000 }; }
		if (action === "remove") { assert.equal(display_id, 7); displays.length = 0; framesByWindow.clear(); return {}; }
		if (displays[0] && looks++ > 0) displays[0].x = 5000;
		return { displays };
	};
	handlers.set_window_frame = ({ window_id, x, y, width, height }) => {
		framesByWindow.set(window_id, { x, y, width, height });
		return { effect: "unverifiable" };
	};
	assert.equal((await run("cua_agent_screen", { action: "move", ...target })).details.effect, "confirmed");
	assert.equal((await run("cua_agent_screen", { action: "move", ...target, window_id: 3 })).details.effect, "confirmed");
	const frames = sent.filter((call) => call.name === "set_window_frame").map((call) => call.args);
	assert.equal(frames.length, 2);
	assert.ok(frames.every((frame) => frame.x >= 5000 && frame.x + frame.width <= 6920 && frame.height === 700));
	assert.equal(sent.filter((call) => call.args.action === "create").length, 1);
	assert.ok(!(await run("cua_agent_screen", { action: "close" })).isError);
	assert.equal(displays.length, 0);
	handlers.set_window_frame = () => ({ isError: true, text: "refused" });
	assert.ok((await run("cua_agent_screen", { action: "move", ...target })).isError);
	assert.ok(!(await run("cua_agent_screen", { action: "close" })).isError);
	assert.equal(displays.length, 0);
});

await scenario("script: actions are read back, read-only scripts are not, a lost result blocks input", async () => {
	handlers.run_script = () => ({ ok: true, value: { ok: true, value: 3, acted: 0 } });
	await run("cua_run_script", { ...target, script: "return 3;" });
	assert.equal(sent.length, 1);
	handlers.run_script = () => ({ ok: true, value: { ok: true, value: 3, acted: 2 } });
	assert.match(textOf(await run("cua_run_script", { ...target, script: "return 3;" })), /AXButton "Next"/);
	handlers.run_script = () => ({ isError: true, ok: false, error: { message: "time limit" } });
	const stopped = await run("cua_run_script", { ...target, script: "return 3;" });
	assert.match(textOf(stopped), /may have run[\s\S]*AXButton "Next"/);
	const count = sent.length;
	assert.ok((await run("cua_run_script", { ...target, script: "return (" })).isError);
	assert.equal(sent.length, count);
});

console.log(JSON.stringify(report, null, 1));
await rm(dir, { recursive: true, force: true });
process.exit();
