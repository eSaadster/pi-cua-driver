---
name: pi-cua-driver
description: Drive native macOS apps from Pi with the cua_* tools, in the background without stealing focus or moving the real pointer. Use for GUI tasks such as filling a form, opening a file in Finder, sending a chat message, or replaying an app workflow.
---

# Drive macOS apps with AX

Use the `cua_*` tools. A separate skill named `cua-driver` (installed by cua-driver itself, often in `~/.agents/skills`) documents the driver's raw CLI and MCP tool names; in Pi it is the wrong guide. Never run `cua-driver call` from bash: the extension refuses it because the CLI skips the guards below and captures a screenshot on every read.

The socket client disables the default agent cursor and clears supported action delays on connection. Skip manual setup.

## Find an app skill first

Before any multi-step GUI task, check `~/.pi/cua-trajectories/` for a matching workflow. Each workflow has its own directory, such as `finder-sort-by-name-001/`.

1. Use `cua_launch_app({bundle_id})` once. Its `pid`, `window_id` and initial AX tree are ready to use. Check the selected title. If the app has no window yet, use `cua_list_windows({pid})`. Do not relaunch after an AX error.
2. Check the matching workflow's `skill.json` against the requested actions, inputs and starting window. Never replay unreviewed actions.
3. For an authorized match, call `cua_replay_trajectory({path:"~/.pi/cua-trajectories/search", args:{city:"London"}})` with the matching directory and arguments. Replay resolves each selector against fresh AX data. It stops if the target is missing or ambiguous. Check partial progress before retrying.
4. For direct replay, the user can enter `/cua-run search {"city":"London"}` in Pi. This command runs the trusted workflow in TypeScript without a model call. The target app must already be running.
5. If a control was renamed, use `cua_replay_trajectory({path, args, smart:true})` or `/cua-run --smart search`. Smart replay sends up to 16 candidate control labels to OpenCode Zen (`jev-1.13-free`). It acts only on a decisive answer, re-reads the window, and never retargets sensitive or modified clicks. Get permission first: window text leaves the machine.

## Record a new workflow

If nothing matches, offer to save the new workflow. **Record only with explicit user permission.** The driver saves action arguments, AX data and screenshots even with video off. Skip recording for sensitive data or a strict zero-capture task.

1. Leave another session's recording alone. The extension checks recording state before starting.
2. Start with `cua_set_recording({enabled:true, output_dir:"~/.pi/cua-trajectories/<app>-<task>-<unique-id>"})`. Use a fresh directory because turn numbers restart at one.
3. Execute the task below. Always stop your recording with `cua_set_recording({enabled:false})`, including on failure or cancellation.
4. Check the returned `skill_path`. Named controls use their role and title, label or identifier from the pre-action tree. Pixel actions and unnamed targets cannot produce a semantic skill. Re-record old indexed workflows. Never reuse stale indices from native turn files.

## Act on the AX tree

Start with the launch tree. For another window or a refresh, use `cua_get_accessibility_tree({pid, window_id})` or `cua_get_window_state({pid, window_id, mode:"ax"})`. After acting, re-read with `since:"latest"` to get only what changed. Each read starts with a header line naming its `snapshot`, `rev`, `on_current_space` and `ax_role`. Only the newest tree stays whole in model context; older ones become "Superseded snapshot sXXXX" summaries, and a recovery read after a failed step keeps the previous read visible as labelled evidence. If the tree is truncated, pass `query` with a role, label or identifier. A filtered result with no matches does not mean the window is empty. For a large tree where only the next actionable control matters, pass `view:"actionable"` with a short `goal`: controls are listed first, matching labels lead, and static text is omitted unless you set `include_static_text:true` or name it in `query`.

### Web apps: rows, composers and sends

- In Slack, Chrome and other web apps an AX press on a sidebar `AXRow` can select the row without opening it. After the press, check the window title (it names the open conversation). If the read note says the title is unchanged, the navigation did not happen: do not press the row again.
- `delivery_mode:"foreground"` and pixel `x`/`y` are fallbacks for a refused background route, an unchanged title after a row press, or a target missing from the tree. Use them only with the user's permission. The extension allows one unconfirmed fallback click per target; a second is refused.
- Before a send (Return in a composer, or a Send button), read the composer and check that its value is exactly the intended text and its label names the intended recipient (`Message to Alex Doe`). Shift+Return adds a line; Return sends.
- The extension never presses Return for you. After one send to a composer, another send there is refused until a later read shows the composer changed (Slack empties it once the message is posted). If it still holds the text, check the conversation for the message and ask the user before sending again. Put at most one send in a `cua_run_steps` call.
- Before an irreversible step, prove the precondition with `cua_verify_state` or an `expect` check (recipient chip present, Send enabled). After it, prove the result independently (composer empty and a new message row). A driver `ok` is not proof. `unknown` is not success.

### Pick the right field

Two fields can share a name. Before typing into a search, filter or recipient field, check its `placeholder` and the labelled container above it (for example `AXGroup (Home)` versus `AXGroup (New message)`). A sidebar "Find a conversation…" filter is not a "To" field: typing there never adds a recipient. A control marked `enabled=false` is not actionable.

### Unverified input and other Spaces

- A reply with `effect:"unverifiable"`, `"suspected_noop"` or `"partial"` (or `committed:"unproven"`) means the input was sent but not confirmed. The extension refuses the next input to that app until a read reconciles it. The refusal says what to do; follow it and never repeat the input blindly: on web content that duplicates text. After a partial type, type only the missing rest.
- Reconciled is not success. The read after an input shows the current state; compare it with the change the input should make. The read starts with an `ℹ` note saying how the input was reconciled.
- A window on the current Space reconciles with one read. When the header says `on_current_space=false`, the tree can lag: read again with `since:"latest"` at least 250 ms after the input. A read that shows no change since a read taken after the input reconciles it.
- If the note says **Stop**, more reads will not help (after 4 off-Space reads). Ask the user to bring the window forward, or end the task and report it. Do not route around it with the CLI, foreground delivery or pixels.
- `since:"latest"` diffs against the extension's own last read of that window. A note saying the diff is against another snapshot means its other indices are not usable: read without `since`.

- Use `element_index` whenever available. Take indices from the latest AX read for the same `(pid, window_id)`. A new snapshot replaces the map. An index that the live read did not return is refused, never remapped; pass `snapshot_id` to make the source snapshot explicit.
- Replace a field with `cua_set_value({pid, window_id, element_index, value})`. Insert text with `cua_type_text({pid, window_id, element_index, text})`. Use `cua_type_text_chars` only when Unicode input or required keystroke simulation cannot work through AX. Leave `delay_ms` unset; the extension no longer forces it to 0.
- **Terminals and custom-drawn apps do not accept AX text writes.** Ghostty, Terminal, iTerm2, cmux, Warp and similar apps render their own text. The driver can report that text was inserted when the terminal still shows an empty prompt. A success reply is not delivery. Check with `cua_screenshot` before sending Return or retrying. Prefer the app's CLI or launch command for terminal work. For a terminal click its pane first; keystrokes posted to a backgrounded terminal with no focused window are discarded without an error.
- Group known actions on a stable window into one `cua_batch`. Pass shared `pid` and `window_id` once. Leave `delay_ms` at zero unless the app needs time between actions.

```json
{
  "pid": 123, "window_id": 456,
  "actions": [
    {"tool":"cua_click", "args":{"element_index":4}},
    {"tool":"cua_set_value", "args":{"element_index":5, "value":"hello"}},
    {"tool":"cua_press_key", "args":{"key":"return"}}
  ]
}
```

Every batch step is validated before the first runs, and a step the driver cannot verify stops the batch. End the batch before a navigation, dialog, menu expansion or other change that requires new indices. When steps need checks or you want the result in the same call, use `cua_run_steps({pid, window_id, steps:[{tool, args, expect}], observe:{}})`: one driver request, stops at the first failure, never resent.

- Put an `expect` on the last `cua_run_steps` step when you know what it should show. It proves the result, and the step then returns without the driver's post-action wait (about 300 ms).
- For a form in web content (Chrome, Electron), use `cua_run_steps`, not `cua_batch`. A field write there often reports `effect:"unverifiable"`, which stops a batch after that step; in `cua_run_steps` the observation read reconciles it in the same call.

When the next step depends on what the app shows, use one `cua_execute_goal` call instead of many turns. Pass the window, a short non-sensitive `goal`, an `allow` list of exact approved controls (press or set_value with fixed values), and a `done` condition checked locally against the live AX tree. A step with exactly one visible approved control runs without a model call; set `ordered:true` for a linear flow. Free Zen decisions are used only when several approved controls are visible at once, and each result reports `decisions` with their source. Each approved action runs at most once. The loop stops at the step limit, on an undecided answer, or when no unique approved control is visible, and returns the current AX tree. Never include credentials, submissions, deletions or payments in `allow`. Verify each action or batch with an AX read. Check the intended change, not just the success flag. On a batch error, use the returned AX tree to resume at the failed step. If the window closed, resolve the new window first.

**Only if the target AX tree is empty**, retry AX once for Chromium or Electron. If it stays empty (for example, a canvas or custom WebView), use `cua_screenshot({pid, window_id})`. AX reads and `cua_run_steps` observations never carry a screenshot, whatever the transport. Use window-local pixels from that image, measured from the top left. Never use vision or SoM for routine inspection. Chromium pixel right-clicks can act as left-clicks.

## Keep the user's app in front

- Launch only requested apps. Use `cua_launch_app({bundle_id, urls:[url]})` for a new browser window. Avoid `open`, `osascript activate`, `cliclick`, global input events and shortcuts that change focus or tabs (⌘L, ⌘⇧G, ⌘1-9, ⌘], ⌘[).
- Use menu bars only when the target is already frontmost. Use `cua_click` with `action:"pick"` and read AX again for menu items.
- On minimized windows, prefer a direct AX write or button press. Return and Space can fail silently.
- Get explicit authorization before destructive actions, quitting an app or changing foreground focus. This also applies to batches and replays.
- For permission or daemon errors, run `/cua-status`. Check Accessibility and Screen Recording in System Settings → Privacy & Security.
