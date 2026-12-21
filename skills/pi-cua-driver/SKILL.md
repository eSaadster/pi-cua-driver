---
name: pi-cua-driver
description: Drive native macOS apps from Pi with the cua_* tools, in the background without stealing focus. Use for GUI tasks such as filling a form, opening a file in Finder, sending a chat message, or replaying an app workflow.
---

# Drive macOS apps with AX

Use the `cua_*` tools. The separate `cua-driver` skill (often in `~/.agents/skills`) documents the raw CLI and is the wrong guide in Pi. Never run `cua-driver call` from bash: the extension refuses it because the CLI skips the guards below and captures a screenshot on every read. The socket client already disables the agent cursor and action delays.

## Find an app skill first

Before a multi-step GUI task, check `~/.pi/cua-trajectories/` for a matching workflow directory (such as `finder-sort-by-name-001/`).

1. Call `cua_launch_app({bundle_id})` once. Use its `pid`, `window_id` and AX tree, and check the selected title. If the app has no window yet, use `cua_list_windows({pid})`. Do not relaunch after an AX error.
2. Check the workflow's `skill.json` against the requested actions, inputs and starting window. Never replay unreviewed actions.
3. For an authorized match, call `cua_replay_trajectory({path:"~/.pi/cua-trajectories/search", args:{city:"London"}})`. Replay resolves each selector against fresh AX data and stops if a target is missing or ambiguous. Check partial progress before retrying.
4. The user can also enter `/cua-run search {"city":"London"}`: it replays without a model call. The app must already be running.
5. If a control was renamed, use `smart:true` (or `/cua-run --smart search`). It sends up to 16 candidate control labels to OpenCode Zen (`jev-1.13-free`), acts only on a decisive answer and never retargets sensitive or modified clicks. Get permission first: window text leaves the machine.

## Record a new workflow

If nothing matches, offer to save the workflow. **Record only with explicit user permission**: the driver saves action arguments, AX data and screenshots even with video off. Skip recording for sensitive data or a zero-capture task.

1. Start with `cua_set_recording({enabled:true, output_dir:"~/.pi/cua-trajectories/<app>-<task>-<unique-id>"})`, always in a fresh directory. The extension leaves another session's recording alone.
2. Do the task. Always stop with `cua_set_recording({enabled:false})`, also on failure or cancellation.
3. Check the returned `skill_path`. Named controls are saved by role and title, label or identifier; pixel actions and unnamed targets cannot produce a semantic skill. Re-record old indexed workflows; never reuse indices from native turn files.

## Act on the AX tree

Start with the launch tree. For another window or a refresh, use `cua_get_accessibility_tree({pid, window_id})`. A `cua_run_steps` reply ends with the post-action tree: read that, not the window again. A reply to an unverified action ends with a tree too. After other actions, re-read with `since:"latest"` to get only what changed. Each read starts with a header naming its `snapshot`, `rev`, `on_current_space` and `ax_role`. Only the newest tree stays whole in context; older ones become "Superseded snapshot" summaries. For a truncated tree pass `query` (role, label, value or identifier; `a|b` for either): the extension reads up to 2000 elements and filters them itself, so multi-line values come back whole and every index of that read stays usable. An empty filtered result does not mean the window is empty, and a note that the driver stopped early means a missing control may still exist: use `query`. For a large tree, `view:"actionable"` with a short `goal` lists matching controls first and omits static text.

- Take `element_index` from the latest read of the same `(pid, window_id)`. An index that read did not return is refused, never remapped; `snapshot_id` names the source snapshot.
- Replace a field with `cua_set_value`; insert text with `cua_type_text`. Use `cua_type_text_chars` only when AX cannot take Unicode or keystrokes are required. Leave `delay_ms` unset.
- **Terminals and custom-drawn apps** (Ghostty, Terminal, iTerm2, cmux, Warp) ignore AX text writes even when the driver reports success. Check with `cua_screenshot` before Return or a retry, and prefer the app's CLI. Click a terminal pane first: keys posted to a terminal with no focused window are dropped silently.
- Group known actions on a stable window into one `cua_batch` with shared `pid` and `window_id`:

```json
{"pid": 123, "window_id": 456, "actions": [
  {"tool":"cua_click", "args":{"element_index":4}},
  {"tool":"cua_set_value", "args":{"element_index":5, "value":"hello"}},
  {"tool":"cua_press_key", "args":{"key":"return"}}]}
```

Every step is validated before the first runs; a step the driver cannot verify stops the batch. End a batch before a navigation, dialog or menu that needs new indices. When steps need proof, use `cua_run_steps({pid, window_id, steps:[{tool, args, expect}], observe:{}})`: one driver request that stops at the first failure and is never resent. Put an `expect` on the last step when you know what it should show; that step then skips the driver's ~300 ms post-action wait. For forms in web content (Chrome, Electron) use `cua_run_steps`, not `cua_batch`: a field write there often reports `effect:"unverifiable"`, which stops a batch, while the observation read reconciles it.

When the next step depends on what the app shows, use one `cua_execute_goal` call: a short non-sensitive `goal`, an `allow` list of exact approved controls (press, or set_value with a fixed value) and a `done` condition checked locally. One visible approved control runs without a model call; `ordered:true` runs a linear flow; free Zen decides only between several visible approved controls, and `decisions` reports the source. Each approved action runs at most once. The loop stops at the step limit, on an undecided answer or with no unique approved control, and returns the AX tree. Never put credentials, submissions, deletions or payments in `allow`.

Check the intended change, not the success flag: in the `cua_run_steps` reply's tree, or with an AX read after other actions. On a batch error, resume from the failed step with the returned tree; if the window closed, find the new one first.

**Only if the AX tree is empty or lacks visible text**, retry once for Chromium or Electron, then try `cua_find_text({pid, window_id, query})`: it returns text with click points and no image. If it says the perception extension is missing, tell the user, never install it yourself, and use `cua_screenshot({pid, window_id})` and window-local pixels from its top left. AX reads and `cua_run_steps` observations never carry a screenshot. Never use vision or SoM for routine inspection.

**Loops and branches** in one window go in one `cua_run_script` call, for example `for (const row of await app.query({role:"row"})) { … }`. Targets are `{role, name, nth?}` with `nth` from 0; return only the values you need. Sends, Return, line breaks and sensitive controls are refused, so end the script before them. If it stops part way, read the tree in the reply before continuing: the earlier actions did run.

**Skip steps with a URL.** When a site's search or page address is known, launch it with the query in the URL (`urls:["https://www.google.com/search?q=f1+highlights"]`) instead of clicking through. The launch waits up to 5 s for the page and says so if it is still loading.

**Plan past the current screen.** Steps for screens your own steps open go in the same `cua_run_steps` call, addressed by `args:{role, name}`: `{"steps":[{"tool":"click","args":{"role":"link","name":"Profile"},"expect":[{"role":"group","name":"Pinned","timeout_ms":8000}]}],"observe":{"query":"Pinned"}}`. Expect the content you came for, not just the URL. A tree shows at most 64 rows; `query` reaches further. A missing or ambiguous target stops the call there with a fresh tree: re-plan from it. Index steps go first. Sends and other sensitive controls are refused by name: end the plan before them.

### Web apps: rows, composers and sends

- A background click, key or hotkey can fail to land: the driver cannot confirm it and the window stays the same. This is common for web content and for windows on another Space, in any app. The same call then sends it once more in the foreground (the driver fronts the window, acts, and restores the app that was in front), but only when the user has not touched the keyboard or mouse for 3 s, never for a send, and once per input. A `cua_run_steps` step whose `expect` fails with the window unchanged is re-sent the same way. The reply says what happened and shows the window: check it before the next step. If it says the user was busy, or the window still did not change, do not repeat the input: tell the user. Routes that needed the foreground are remembered per app, control type and Space in `~/.pi/cua-routes.json` and used first next time; a remembered route that stops working is dropped.
- `delivery_mode:"foreground"` and pixel `x`/`y` are fallbacks for a refused background route, a title still unchanged after the click's own retry, or a target missing from the tree. Use them only with the user's permission. One unconfirmed fallback click per target is allowed; a second is refused.
- Before a send (Return in a composer, or a Send button), read the composer: its value must be exactly the intended text and its label must name the recipient (`Message to Alex Doe`). Shift+Return adds a line; Return sends.
- The extension never presses Return for you. After a send, another send to that composer is refused until a later read shows it changed. If it still holds the text, check the conversation and ask the user before sending again. At most one send per `cua_run_steps` call.
- Prove the precondition of an irreversible step with `cua_verify_state` or an `expect` (recipient chip present, Send enabled), and prove the result independently afterwards (composer empty, new message row). A driver `ok` is not proof; `unknown` is not success.
- Two fields can share a name. Before typing into a search, filter or recipient field, check its `placeholder` and labelled container (`AXGroup (Home)` versus `AXGroup (New message)`). A sidebar "Find a conversation…" filter is not a "To" field. `enabled=false` is not actionable.

### Unverified input and other Spaces

- `effect:"unverifiable"` (or `committed:"unproven"`) means the input was sent but not confirmed. The tool then reads the window itself, inside the same call, and its reply ends with that tree: act from it, do not read again to reconcile. Never repeat the input blindly (on web content that duplicates text).
- `"suspected_noop"`, `"partial"`, a failed follow-up read or a `Stop` note still refuse the next input: follow the refusal. After a partial type, type only the missing rest.
- A reply that starts `⚠ The driver acted on [N] …` means the rows moved under that index and another control may have been hit. Check the window title and the tree in that reply before typing or sending anything.
- Reconciled is not success: compare the read (it starts with an `ℹ` note) with the change the input should make.
- A window on another Space still takes input in the background: keep working, do not ask the user to move it. With `on_current_space=false` only the tree can lag, so the tool reads twice, 250 ms apart, before it answers; you read again only when a reply says `not reconciled`.
- If the note says **Stop** (after 4 off-Space reads), ask the user to bring the window forward or end the task. Do not route around it with the CLI, foreground delivery or pixels.
- A note saying the `since` diff is against another snapshot means its other indices are unusable: read without `since`.

## Keep the user's app in front

- Launch only requested apps; use `cua_launch_app({bundle_id, urls:[url]})` for a browser window. Avoid `open`, `osascript activate`, `cliclick`, global input events and focus or tab shortcuts (⌘L, ⌘⇧G, ⌘1-9, ⌘], ⌘[).
- Run a menu command with `cua_invoke_menu({pid, window_id, path:["File","New Window"]})`, also when a background context menu is refused. The app may come forward for a moment, so the tool waits for the user to be idle; if it says they are busy, tell them. A wrong path lists the items at that level. Never use it to send.
- When the user wants the work off their screen, `cua_agent_screen({action:"move", pid, window_id})` puts the window on a virtual display. Always finish with `{action:"close"}`, also after a failure: it returns the windows.
- On minimized windows prefer a direct AX write or button press; Return and Space can fail silently.
- Get explicit authorization before destructive actions, quitting an app or changing foreground focus, also in batches and replays.
- For permission or daemon errors, run `/cua-status` and check Accessibility and Screen Recording in System Settings → Privacy & Security.
