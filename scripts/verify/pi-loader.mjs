// Load the extension through Pi's real extension loader (jiti + TypeBox 1.x
// aliases), then exercise batch validation. This is the path that crashed in
// the Slack run with "Value.Errors(...).First is not a function"; plain
// `node --test` resolves @sinclair/typebox 0.34 and never sees it.
//
// Usage: node scripts/verify/pi-loader.mjs [extension.ts] [pi-coding-agent dir]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = resolve(process.argv[2] ?? join(repo, "extensions/cua-driver.ts"));
const candidates = [
	process.argv[3],
	process.env.PI_CODING_AGENT_DIR,
	join(repo, "node_modules/@mariozechner/pi-coding-agent"),
	(() => { try { return join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@mariozechner/pi-coding-agent"); } catch { return undefined; } })(),
].filter(Boolean);
const piDir = candidates.find((dir) => existsSync(join(dir, "dist/core/extensions/loader.js")));
if (!piDir) {
	console.error("Pi coding agent not found. Install it or set PI_CODING_AGENT_DIR.");
	process.exit(2);
}
const piVersion = JSON.parse(await readFile(join(piDir, "package.json"), "utf8")).version;

// A fake driver: no daemon, and every CLI call is logged and answered.
const dir = await mkdtemp("/tmp/pi-cua-loader-");
const cli = join(dir, "cua-driver");
await writeFile(cli, `#!/bin/sh
if [ "$1" = status ]; then echo 'Cua Driver daemon is not running'; exit 0; fi
echo "$@" >> '${dir}/calls'
echo '{"ok":true}'
`, { mode: 0o700 });
await writeFile(join(dir, "calls"), "");
process.env.CUADRIVER_PATH = cli;

const { loadExtensions } = await import(pathToFileURL(join(piDir, "dist/core/extensions/loader.js")).href);
const loaded = await loadExtensions([extensionPath], repo);
const report = { pi: piVersion, extension: extensionPath };
try {
	assert.deepEqual(loaded.errors, [], "extension failed to load");
	const tool = (name) => loaded.extensions[0].tools.get(name)?.definition;
	const batch = tool("cua_batch");
	assert.ok(batch && tool("cua_execute_goal"), "tools missing");
	const typeboxPackage = [join(piDir, "node_modules/typebox/package.json"), join(piDir, "../../typebox/package.json")].find(existsSync);
	report.typebox = typeboxPackage ? JSON.parse(await readFile(typeboxPackage, "utf8")).version : "unknown";

	const invalid = await batch.execute("t", { pid: 1, window_id: 2, actions: [{ tool: "cua_set_value", args: { element_index: 1 } }] }, undefined, undefined, {});
	const text = invalid.content.map((part) => part.text ?? "").join("\n");
	report.invalid_step = text.split("\n")[0];
	assert.doesNotMatch(text, /is not a function/, "TypeBox API crash");
	assert.match(text, /Invalid cua_set_value arguments at .*value/, "unclear validation error");
	assert.equal(await readFile(join(dir, "calls"), "utf8"), "", "an invalid batch reached the driver");

	const valid = await batch.execute("t", { pid: 1, window_id: 2, actions: [{ tool: "cua_press_key", args: { key: "return" } }] }, undefined, undefined, {});
	assert.equal(valid.isError ?? false, false, JSON.stringify(valid.content));
	assert.match(await readFile(join(dir, "calls"), "utf8"), /call press_key/);
	report.valid_step = "dispatched";
	console.log(JSON.stringify({ ...report, result: "pass" }));
} catch (error) {
	console.log(JSON.stringify({ ...report, result: "fail", error: error.message }));
	process.exitCode = 1;
} finally {
	await rm(dir, { recursive: true, force: true });
}
