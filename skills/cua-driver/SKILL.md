---
name: cua-driver
description: Drive native macOS apps in the background without stealing focus or moving the real pointer. Use for GUI tasks such as filling a form, opening a file in Finder, or replaying an app workflow.
---

# Drive macOS apps with AX

At session start, call `cua_set_agent_cursor_enabled({enabled:false})` once. If the user needs a visible cursor, minimize motion instead:
`cua_set_agent_cursor_motion({glide_duration_ms:50, dwell_after_click_ms:0, arc_size:0, spring:1})`.

## Find an app skill first

Before any multi-step GUI task, check `~/.pi/cua-trajectories/` for a matching workflow. Each workflow has its own directory, such as `finder-sort-by-name-001/`.

1. Resolve the requested app with `cua_launch_app({bundle_id})`. Reuse its `pid` and `windows`. Use `cua_list_windows({pid})` if necessary.
2. **Always start window inspection with `cua_get_accessibility_tree({pid, window_id})`** or `cua_get_window_state({pid, window_id, mode:"ax"})`. Both populate the window's element cache without a screenshot.
3. Match the requested outcome, inputs, app, window and starting state against the trusted recording. Check its `turn-*/action.json` files. Never replay unreviewed actions or assume that old IDs or indices still refer to the same controls. The recorder omits AX reads. Reject a recording if its targets cannot be verified from the current state.
4. On an exact, authorized match, immediately call `cua_replay_trajectory({path:"~/.pi/cua-trajectories/finder-sort-by-name-001", delay_ms:0})` with the matching directory. The driver runs the turns without model calls. Verify the outcome with a fresh AX read. On failure, inspect partial progress before continuing. Never repeat completed side effects.

## Record a new workflow

If nothing matches, offer to save the new workflow. **Record only with explicit user permission.** The driver saves action arguments, AX data and screenshots even with video off. Skip recording for sensitive data or a strict zero-capture task.

1. Check `cua_get_recording_state({})`. Leave another session's recording alone.
2. Start with `cua_set_recording({enabled:true, output_dir:"~/.pi/cua-trajectories/<app>-<task>-<unique-id>"})`. Use a fresh directory because turn numbers restart at one.
3. Execute the task below. Always stop your recording with `cua_set_recording({enabled:false})`, including on failure or cancellation.
4. The driver saves turns in that directory. Report the path and any replay limitations. Do not treat a partial recording or a sequence with stale targets as reusable.

## Act on the AX tree

- Use `element_index` whenever available. Take indices from the latest AX read for the same `(pid, window_id)`. A new snapshot replaces the map.
- Replace a field with `cua_set_value({pid, window_id, element_index, value})`. Insert text with `cua_type_text({pid, window_id, element_index, text})` via AXSelectedText. Use `cua_type_text_chars` only if Unicode input or required keystroke simulation cannot work through AX.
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

End the batch before a navigation, dialog, menu expansion or other change that requires new indices. Verify each action or batch with an AX read. Check the intended change, not just the success flag. On a batch error, use the returned AX tree to resume at the failed step. If the window closed, resolve the new window first.

**Only if the target AX tree is empty**, retry AX once for Chromium or Electron. If it stays empty (for example, a canvas or custom WebView), use `cua_screenshot({pid, window_id})`. Use window-local pixels from that image, measured from the top left. Never use vision or SoM for routine inspection. Chromium pixel right-clicks can act as left-clicks.

## Keep the user's app in front

- Launch only requested apps. Use `cua_launch_app({bundle_id, urls:[url]})` for a new browser window. Avoid `open`, `osascript activate`, `cliclick`, global input events and shortcuts that change focus or tabs (⌘L, ⌘⇧G, ⌘1–9, ⌘], ⌘[).
- Use menu bars only when the target is already frontmost. Use `cua_click` with `action:"pick"` and read AX again for menu items.
- On minimized windows, prefer a direct AX write or button press. Return and Space can fail silently.
- Get explicit authorization before destructive actions, quitting an app or changing foreground focus. This also applies to batches and replays.
- For permission or daemon errors, run `/cua-status`. Check Accessibility and Screen Recording in System Settings → Privacy & Security.
