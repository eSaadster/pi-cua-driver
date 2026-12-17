# pi-cua-driver

[Pi](https://pi.dev) can fill in a form in a background macOS window while you keep typing in your editor. The extension uses [cua-driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) to target the app without moving your pointer.

Pi first reads the form without taking a screenshot. It can then fill two fields and click Search in one batch. A second window read lets Pi check the search results.

## What changed

- **Window reads default to Accessibility (AX).** Pi gets the labels, values and indices of controls without capturing a PNG. The [skill](skills/cua-driver/SKILL.md) also tells Pi to disable or minimize cursor animation at session start.
- **One model call can request several actions.** `cua_batch` runs them in order. By default, the extension adds no delay between actions.
- **Pi can reuse a recorded workflow.** The skill checks `~/.pi/cua-trajectories/` before a multi-step task. A matching recording can run without a model call between steps.
- **The extension reuses a Unix socket.** Each action still reaches the driver separately, but the extension avoids starting a CLI process for each one.

In a local test, `get_screen_size` took a median of **0.32 ms over a warm socket** and **45.99 ms through the CLI**. The test ran 25 calls per method with `cua-driver` 0.5.5. It measured the time for one driver call. It excluded model responses and the time an app takes to update its window.

## Install on macOS

Install `cua-driver` with the upstream installer:

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"
```

In System Settings > Privacy & Security, grant `CuaDriver.app` access to Accessibility and Screen Recording.

Install the extension and skill for all Pi projects:

```bash
pi install git:github.com/eSaadster/pi-cua-driver
```

For the current project only, use this command instead:

```bash
pi install -l git:github.com/eSaadster/pi-cua-driver
```

In Pi, run `/cua-status` to check the installation, daemon and permissions. Then try a read-only task:

> List the buttons in the current Finder window. Keep my editor in front and do not take a screenshot.

## Example: fill two fields and click Search

Suppose a search form has fields for a city and a street. Pi calls `cua_launch_app` to get the process ID (`pid`) and window ID (`window_id`). It then calls `cua_get_accessibility_tree` for that window. `cua_get_window_state` with `mode: "ax"` gives the same result.

If the AX tree lists City as `[4]`, Street as `[5]` and Search as `[6]`, Pi can send this `cua_batch` request:

```json
{
  "pid": 123,
  "window_id": 456,
  "actions": [
    {"tool": "cua_set_value", "args": {"element_index": 4, "value": "London"}},
    {"tool": "cua_set_value", "args": {"element_index": 5, "value": "Baker Street"}},
    {"tool": "cua_click", "args": {"element_index": 6}}
  ]
}
```

Use the IDs and indices from your window. Each AX read replaces the index map for that window. `cua_set_value` replaces a field in one write. To insert text at the current selection, use `cua_type_text`.

**End the batch where the next action depends on the app.** For example, entering a city might open a list of suggestions. In that case, stop after the city field and read the AX tree again. A fixed `delay_ms` can give the app time to respond, but it cannot identify a new control.

If the street field rejects the write, the batch stops at step 2. The city stays in the form, and Pi does not click Search. The error includes the failed step and a fresh AX tree if the window is still accessible. Check the current values before retrying.

After a successful batch, Pi reads the AX tree to check the result. If the tree stays empty, as it can for a custom canvas, Pi can use `cua_screenshot` and window-local coordinates.

## Record and replay an app workflow

A trajectory is a directory of recorded actions. **Recording saves input values, AX data and screenshots, even with video off.** Keep passwords and sensitive content out of recordings.

1. Ask Pi to record a new workflow. Pi checks `cua_get_recording_state` to avoid interrupting another recording.
2. With your permission, Pi starts `cua_set_recording` with `enabled: true`. By default, the extension creates a new directory under `~/.pi/cua-trajectories/`.
3. Pi performs the task and stops recording with `enabled: false`. The driver saves each action in a separate turn directory.

Before replay, Pi checks the saved actions against your request and the current window. The driver records actions but omits AX reads. A saved index can point to a different control after the app restarts or the window changes.

If the targets still match, `cua_replay_trajectory` runs the saved actions in order and stops on the first error. If Pi cannot verify the targets, it must read the current controls and plan the actions again.

## Connection failures

The extension finds the Unix socket through `cua-driver status` and connects to `cua-driver serve`. If it cannot connect, it uses `cua-driver call`.

If the connection drops after dispatch, the app may already have received the action. The extension reports the error without repeating the action through the CLI. Check the window before retrying a submission.

## Tool reference

| Task | Tools |
| --- | --- |
| Find an app or window | `cua_launch_app`, `cua_list_apps`, `cua_list_windows` |
| Read a window | `cua_get_accessibility_tree`, `cua_get_window_state`, `cua_screenshot`, `cua_zoom` |
| Run a sequence | `cua_batch` |
| Click or scroll | `cua_click`, `cua_double_click`, `cua_right_click`, `cua_scroll` |
| Enter text or send keys | `cua_set_value`, `cua_type_text`, `cua_type_text_chars`, `cua_press_key`, `cua_hotkey` |
| Record or replay | `cua_set_recording`, `cua_get_recording_state`, `cua_replay_trajectory` |
| Control the cursor overlay | `cua_set_agent_cursor_enabled`, `cua_set_agent_cursor_motion`, `cua_get_agent_cursor_state`, `cua_move_cursor` |
| Check the display | `cua_get_screen_size`, `cua_get_cursor_position` |
| Check permissions or configure the driver | `cua_check_permissions`, `cua_get_config`, `cua_set_config` |

## Development

Use Node.js 20.6 or later. Run `npm install` to install dependencies. Run `npm run build` to compile TypeScript. `npm test` builds the project and runs the tests against a mock daemon and CLI. The tests do not control real apps.

## License

[MIT](LICENSE)
