import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.platform !== "darwin" || !process.argv.includes("--allow-virtual-display")) {
  console.error("Run on an unlocked macOS desktop after building: node scripts/verify/agent-screen.mjs --allow-virtual-display");
  process.exit(2);
}

const { getDaemonStatus } = await import("../../dist/src/client.js");
const { closeDaemonConnection } = await import("../../dist/src/daemon.js");
const { agentScreen, closeAgentScreen } = await import("../../dist/src/native.js");
assert.ok((await getDaemonStatus()).socketPath, "Start the cua-driver daemon with Accessibility permission first");

const dir = await mkdtemp(join(tmpdir(), "pi-cua-agent-screen-"));
const exe = join(dir, "AgentScreenHost");
const source = fileURLToPath(new URL("./fixtures/AgentScreenHost.swift", import.meta.url));
let host, lines, cleanupNeeded = false;
const expiry = (label) => sleep(5_000, undefined, { ref: false }).then(() => { throw new Error(`Timed out: ${label}`); });
async function next(label) {
  const { value, done } = await Promise.race([lines.next(), expiry(label)]);
  assert.ok(!done, `Fixture stopped while waiting for ${label}`);
  const reply = JSON.parse(value);
  assert.ok(!reply.error, reply.error);
  return reply;
}
async function command(text) {
  host.stdin.write(text + "\n");
  return next(text);
}
function ok(result) {
  assert.ok(!result.isError, result.content[0]?.text ?? "Agent screen action failed");
  return result.details;
}
function sameBounds(actual, expected, label) {
  for (const key of ["X", "Y", "Width", "Height"]) {
    assert.ok(Math.abs(actual?.[key] - expected?.[key]) <= 2, `${label} ${key}: ${actual?.[key]} vs ${expected?.[key]}`);
  }
}
function contained(window, display) {
  const { X, Y, Width, Height } = window;
  return X >= display.X && Y >= display.Y && X + Width <= display.X + display.Width && Y + Height <= display.Y + display.Height;
}
function unchanged(state, baseline) {
  assert.equal(state.frontPid, baseline.frontPid, "The frontmost app changed");
  assert.equal(state.activations, baseline.activations, "An app activated during the test");
  assert.equal(state.windows.sibling.id, baseline.windows.sibling.id, "Sibling window identity changed");
  assert.equal(state.windows.sibling.minimized, baseline.windows.sibling.minimized, "Sibling window minimization changed");
  sameBounds(state.windows.sibling.bounds, baseline.windows.sibling.bounds, "Sibling window");
}

const interrupts = new AbortController();
function interrupt() { interrupts.abort(new Error("Agent-screen test interrupted")); }
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  await promisify(execFile)("swiftc", ["-swift-version", "6", "-parse-as-library", source, "-o", exe], { signal: interrupts.signal });
  host = spawn(exe, [], { stdio: ["pipe", "pipe", "inherit"] });
  host.stdin.on("error", () => {}); // next() reports an exited host via stdout EOF.
  lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const ready = await Promise.race([next("fixture startup"), once(host, "error").then(([error]) => { throw error; })]);
  assert.equal(ready.ready, true);
  assert.equal(ready.pid, host.pid);
  const before = await command("state");
  assert.ok(before.frontPid > 0 && before.frontPid !== host.pid, "The test app must start in the background");
  const target = before.windows.target;
  assert.ok(target.bounds && before.windows.sibling.bounds, "WindowServer did not report both fixture windows");
  interrupts.signal.throwIfAborted();
  cleanupNeeded = true;
  const moved = ok(await agentScreen({ action: "move", pid: host.pid, window_id: target.id }, interrupts.signal));
  interrupts.signal.throwIfAborted();
  assert.equal(moved.effect, "confirmed");
  assert.ok(Number.isInteger(moved.display_id), "Agent screen did not report a display ID");
  const offscreen = await command(`state ${moved.display_id}`);
  assert.ok(offscreen.display && offscreen.windows.target.bounds, "No independent WindowServer bounds for display and target");
  assert.ok(!contained(target.bounds, offscreen.display), "Target was already inside the agent display before the move");
  assert.ok(contained(offscreen.windows.target.bounds, offscreen.display), "Target did not land inside the agent display");
  assert.equal(offscreen.windows.target.id, target.id);
  unchanged(offscreen, before);

  const closed = await closeAgentScreen();
  if (closed.details.open === false) cleanupNeeded = false;
  assert.equal(ok(closed).open, false);
  const after = await command("state");
  unchanged(after, before);
  assert.equal(after.windows.target.id, target.id);
  sameBounds(after.windows.target.bounds, target.bounds, "Returned target");
  interrupts.signal.throwIfAborted();
  console.log("Agent-screen round trip verified; sibling window and foreground app unchanged.");
} finally {
  try {
    if (cleanupNeeded) ok(await closeAgentScreen());
  } finally {
    closeDaemonConnection();
    if (host?.pid && host.exitCode === null && host.signalCode === null) {
      const exited = once(host, "exit");
      host.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
