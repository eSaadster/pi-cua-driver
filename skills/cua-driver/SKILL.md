---
name: cua-driver
description: Drive native macOS apps in the background without stealing focus or moving the real pointer. Use for GUI tasks such as filling a form, opening a file in Finder, or replaying an app workflow.
---

# Drive macOS apps with AX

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

Start with the launch tree. For another window or a refresh, use `cua_get_accessibility_tree({pid, window_id})` or `cua_get_window_state({pid, window_id, mode:"ax"})`. Only the latest tree stays in model context. If the tree is truncated, pass `query` with a role, label or identifier. A filtered result with no matches does not mean the window is empty.

- Use `element_index` whenever available. Take indices from the latest AX read for the same `(pid, window_id)`. A new snapshot replaces the map.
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

End the batch before a navigation, dialog, menu expansion or other change that requires new indices.

When the next step depends on what the app shows, use one `cua_execute_goal` call instead of many turns. Pass the window, a short non-sensitive `goal`, an `allow` list of exact approved controls (press or set_value with fixed values), and a `done` condition checked locally against the live AX tree. Free Zen decisions choose only among currently visible approved controls. Each approved action runs at most once. The loop stops at the step limit, on an undecided answer, or when no unique approved control is visible, and returns the current AX tree. Never include credentials, submissions, deletions or payments in `allow`. Verify each action or batch with an AX read. Check the intended change, not just the success flag. On a batch error, use the returned AX tree to resume at the failed step. If the window closed, resolve the new window first.

**Only if the target AX tree is empty**, retry AX once for Chromium or Electron. If it stays empty (for example, a canvas or custom WebView), use `cua_screenshot({pid, window_id})`. Use window-local pixels from that image, measured from the top left. Never use vision or SoM for routine inspection. Chromium pixel right-clicks can act as left-clicks.

## Keep the user's app in front

- Launch only requested apps. Use `cua_launch_app({bundle_id, urls:[url]})` for a new browser window. Avoid `open`, `osascript activate`, `cliclick`, global input events and shortcuts that change focus or tabs (⌘L, ⌘⇧G, ⌘1-9, ⌘], ⌘[).
- Use menu bars only when the target is already frontmost. Use `cua_click` with `action:"pick"` and read AX again for menu items.
- On minimized windows, prefer a direct AX write or button press. Return and Space can fail silently.
- Get explicit authorization before destructive actions, quitting an app or changing foreground focus. This also applies to batches and replays.
- For permission or daemon errors, run `/cua-status`. Check Accessibility and Screen Recording in System Settings → Privacy & Security.
