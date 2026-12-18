#!/usr/bin/env node
// Live check of the Slack-run failure shape on a loopback page in an isolated Chrome.
// The page has a sidebar filter and a "To" field with the same accessible label, a
// composer, and a Send button disabled until a recipient is added. It drives the page
// through the extension's compiled action path (dist/src) and the shared daemon, and
// checks with the page server, not the driver's reply.
// Nothing leaves the machine: the server listens on 127.0.0.1 and "send" only logs.
// Usage: npm run build && node scripts/verify/two-pane.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const exec = promisify(execFile);
const dist = join(dirname(fileURLToPath(import.meta.url)), "../../dist/src");
const { getWindowAX } = await import(join(dist, "windows.js"));
const { performAction } = await import(join(dist, "trajectory.js"));
const control = async (name, args) => JSON.parse((await exec("cua-driver", ["call", name, JSON.stringify(args)], { timeout: 20_000, maxBuffer: 8 << 20 })).stdout);
const flags = ["--force-renderer-accessibility", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"];

const dir = await mkdtemp("/tmp/pi-cua-twopane-");
const nonce = basename(dir), profile = join(dir, "profile"), tab = `TwoPane ${nonce}`;
const events = [];
const page = `<!doctype html><meta charset=utf-8><link rel=icon href=data:,><title>${tab}</title>
<div role=group aria-label=Workspace style="display:flex;gap:24px">
 <nav role=group aria-label=Home><input id=filter aria-label="Channel or user name" placeholder="Find a conversation…"></nav>
 <main role=group aria-label="New message">
  <input id=to aria-label="Channel or user name" placeholder="Add people">
  <p id=chips role=group aria-label=Recipients></p>
  <textarea id=msg aria-label="Message (no recipients selected)"></textarea>
  <button id=send disabled>Send</button>
  <ul id=log aria-label=Messages></ul>
 </main>
</div>
<script>
const report = (kind, data) => fetch('/${nonce}/event', {method:'POST', body: JSON.stringify({kind, ...data})});
let recipient = '';
filter.addEventListener('input', () => report('filter', {value: filter.value}));
to.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !to.value.trim()) return;
  recipient = to.value.trim(); to.value = '';
  const chip = document.createElement('button'); chip.textContent = 'Remove ' + recipient; chips.append(chip);
  send.disabled = false; msg.setAttribute('aria-label', 'Message ' + recipient);
  report('recipient', {to: recipient});
});
send.addEventListener('click', async () => {
  if (!recipient) return;
  await report('send', {to: recipient, text: msg.value});
  const li = document.createElement('li'); li.textContent = msg.value; log.append(li); msg.value = '';
});
</script>`;
const server = createServer((req, res) => {
  if (req.url === `/${nonce}/app`) return res.writeHead(200, { "content-type": "text/html" }).end(page);
  if (req.method === "POST" && req.url === `/${nonce}/event`) {
    let body = ""; req.on("data", (c) => body += c);
    return req.on("end", () => { events.push(JSON.parse(body)); res.end(); });
  }
  res.writeHead(404).end();
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/${nonce}/app`;

const checks = [], actions = [];
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, ...(detail !== undefined && { detail }) }); };
const text = (r) => r.content.find((p) => p.type === "text")?.text ?? "";
const indexOf = (tree, re) => { const m = tree.match(re); return m ? Number(m[1]) : undefined; };
let pid;
try {
  const launch = await control("launch_app", { bundle_id: "com.google.Chrome", creates_new_application_instance: true,
    additional_arguments: [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", ...flags, url] });
  const { stdout } = await exec("ps", ["-p", String(launch.pid), "-o", "command="]);
  assert(stdout.includes(`--user-data-dir=${profile} `), "Could not prove the isolated Chrome PID");
  pid = launch.pid;
  let window_id, tree = "";
  for (let i = 0; i < 100 && !tree.includes("Add people"); i++) {
    window_id ??= (await control("list_windows", { pid })).windows.find((w) => w.layer === 0 && w.title === tab)?.window_id;
    if (window_id) tree = text(await getWindowAX(pid, window_id));
    else await sleep(150);
  }
  assert(window_id && tree.includes("Add people"), "Fixture page did not appear in AX");
  const read = async (query) => text(await getWindowAX(pid, window_id, undefined, query));
  const act = async (name, args) => {
    const r = await performAction(name, { pid, window_id, ...args }, {});
    const d = r.details ?? {};
    actions.push({ name, error: r.isError ? text(r).slice(0, 200) : undefined, effect: d.effect, committed: d.committed, on_current_space: d.on_current_space });
    return r;
  };
  const header = tree.split("\n")[0];
  check("header names the snapshot", /snapshot=s[0-9a-f]{8}/.test(header), header);
  if (process.env.TWO_PANE_DUMP) console.error(tree);

  // 1. The two same-label fields are distinguishable by container and placeholder.
  // Chrome reports names as titles ("…"); Electron/Slack reported them as labels ((…)).
  const name = (s) => String.raw`(?:"${s}"|\(${s}\))`;
  const group = (s) => tree.search(new RegExp(`AXGroup ${name(s)}`));
  const filterRe = new RegExp(String.raw`\[(\d+)\] AXTextField ${name("Channel or user name")} placeholder="Find a conversation…"`);
  const toRe = new RegExp(String.raw`\[(\d+)\] AXTextField ${name("Channel or user name")} placeholder="Add people"`);
  const home = group("Home"), compose = group("New message");
  check("filter shown under Home with its placeholder", home >= 0 && compose > home && filterRe.test(tree.slice(home, compose)));
  check("To field shown under New message with its placeholder", compose >= 0 && toRe.test(tree.slice(compose)));
  const sendLine = tree.split("\n").find((l) => /AXButton[^\n]*Send/.test(l) && !/Remove/.test(l));
  check("Send shown as disabled before a recipient", /disabled|enabled=false/.test(sendLine ?? ""), sendLine);

  // 2. An index from a superseded read is refused, and nothing reaches the page.
  const staleTo = indexOf(tree, toRe);
  await read("Send");
  const stale = await act("set_value", { element_index: staleTo, value: "fixture-user" });
  check("stale index refused before dispatch", stale.isError && /not in live snapshot|superseded/.test(text(stale)) && events.length === 0, text(stale).slice(0, 160));

  // 3. Type the recipient into the To field, not the filter.
  tree = await read();
  const toIdx = indexOf(tree, toRe), filterIdx = indexOf(tree, filterRe);
  const setTo = await act("set_value", { element_index: toIdx, value: "fixture-user" });
  if (setTo.isError) throw new Error(`set_value To failed: ${text(setTo)}`);
  // The driver could not confirm that input; a blind repeat must be refused until a read shows the result.
  if (setTo.details?.effect === "unverifiable" || setTo.details?.committed === "unproven") {
    const repeat = await act("set_value", { element_index: toIdx, value: "fixture-user" });
    await sleep(300);
    check("repeat input before a read is refused", repeat.isError && /not verified/.test(text(repeat)) && events.length === 0, text(repeat).slice(0, 160));
  }
  tree = await read();
  const after = (await read()).split("\n");
  // Chrome drops the placeholder once a field has a value, so follow the indices.
  const row = (i) => after.find((l) => l.trimStart().startsWith(`[${i}] `)) ?? "";
  check("value landed in To, filter untouched", /= "fixture-user"/.test(row(toIdx)) && !/fixture-user/.test(row(filterIdx)) && !events.some((e) => e.kind === "filter"),
    after.filter((l) => /AXTextField/.test(l) && !/Address/.test(l)));
  tree = await read();
  const enter = await act("press_key", { element_index: indexOf(tree, toRe), key: "return" });
  for (let i = 0; i < 20 && !events.some((e) => e.kind === "recipient"); i++) await sleep(100);
  check("Return in To added the recipient (page event)", !enter.isError && events.filter((e) => e.kind === "recipient").length === 1, text(enter).slice(0, 160));

  // 4. Precondition proof from AX before the irreversible step.
  tree = await read();
  const send2 = tree.split("\n").find((l) => /AXButton[^\n]*Send/.test(l) && !/Remove/.test(l)) ?? "";
  const recipientShown = /Remove fixture-user/.test(tree) && /Message fixture-user/.test(tree);
  check("AX shows recipient chip, composer label and enabled Send", recipientShown && !/disabled|enabled=false/.test(send2), send2);
  if (recipientShown) {
    const msgIdx = indexOf(tree, new RegExp(String.raw`\[(\d+)\] AXTextArea ${name("Message fixture-user")}`));
    const typed = await act("set_value", { element_index: msgIdx, value: "fixture hello" });
    if (typed.isError) throw new Error(`set_value composer failed: ${text(typed)}`);
    tree = await read();
    const sendIdx = indexOf(tree, /\[(\d+)\] AXButton[^\n]*\bSend\b/);
    const clicked = await act("click", { element_index: sendIdx });
    for (let i = 0; i < 20 && !events.some((e) => e.kind === "send"); i++) await sleep(100);
    const sends = events.filter((e) => e.kind === "send");
    check("exactly one send, to the right recipient, with the text", !clicked.isError && sends.length === 1 && sends[0].to === "fixture-user" && sends[0].text === "fixture hello", sends);
    tree = await read();
    check("independent result proof: new message row in AX", /fixture hello/.test(tree.slice(tree.indexOf("Messages"))));
  }
} catch (error) {
  check("run completed", false, error.message);
} finally {
  if (pid) {
    const { stdout } = await exec("ps", ["-p", String(pid), "-o", "command="]).catch(() => ({ stdout: "" }));
    if (stdout.includes(`--user-data-dir=${profile} `)) { process.kill(pid, "SIGTERM"); for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); await sleep(100); } catch { break; } } }
  }
  await new Promise((ok) => { server.close(ok); server.closeAllConnections(); });
  await rm(dir, { recursive: true, force: true });
}
const pass = checks.every((c) => c.ok);
console.log(JSON.stringify({ pass, checks, actions, page_events: events }, null, 1));
process.exitCode = pass ? 0 : 1;
