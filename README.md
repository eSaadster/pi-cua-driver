# pi-cua-driver

[Pi](https://pi.dev) can fill in a form in a background macOS window while you keep typing in your editor. The extension uses [cua-driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) to target the app without moving your pointer.

Pi first reads the form without taking a screenshot. It can then fill two fields and click Search in one batch. A second window read lets Pi check the search results.

## What changed

Pi can launch an app and read its controls in one call. `cua_launch_app` returns the process ID, selected window ID and initial Accessibility (AX) tree. The form example below uses those indices to fill two fields and click Search in one batch.

The extension sends a capped list of controls and nonempty static text. One Chrome snapshot fell from **12,585 to 1,068 tokens** (`o200k_base`). Pi sends the latest AX snapshot to the model and summarizes earlier snapshots. Your saved session history stays intact. macOS still walks the full tree.

Run `/cua-run search {"city":"London"}` to replay a saved form workflow without a model call. The extension checks the live AX tree for each saved selector and stops if the target is missing or ambiguous.

Add `--smart` to repair a renamed control. Smart replay asks OpenCode Zen's free `jev-1.13-free` model which live control matches the recorded one. It acts only when the answer is decisive and the control is safe to retarget.

For branching navigation, `cua_execute_goal` runs the loop in one call. Pi approves exact controls, and free Zen decisions pick the next one until a local completion check passes.

On socket connect, the extension disables the default agent cursor and clears any action delays reported by the daemon. Driver 0.5.5 reports no such delays.

In a local test, `get_screen_size` took a median of 0.32 ms over a warm socket and 45.99 ms through the CLI. The test ran 25 calls per method on driver 0.5.5. It measured driver calls only.

If Pi is already open, run `/reload`. If an older workflow stores numeric indices, record it again to create a `skill.json` for `/cua-run`.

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

Suppose a search form has fields for a city and a street. One `cua_launch_app` call returns `pid`, `window_id`, the window list and `tree_markdown`. Check the selected window title before acting. If the app has no window yet, use `cua_list_windows` instead of launching it again.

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

After a batch, check the result with `cua_get_accessibility_tree` or `cua_get_window_state` in `ax` mode. If the unfiltered tree stays empty, use `cua_screenshot` for a custom canvas.

### Find a control in a large window

The extension removes group wrappers and limits the displayed tree to six levels, 64 rows and 3,500 characters. If a control falls outside that limit, request a new AX read with a case-insensitive `query`:

```json
{"pid": 123, "window_id": 456, "query": "Street"}
```

The driver filters the result before the extension applies the display limits. Each read replaces the previous index map.

## Record and replay an app workflow

A trajectory is a directory of recorded actions. **Recording saves input values, AX data and screenshots, even with video off.** Keep passwords and sensitive content out of recordings.

1. Ask Pi to record the form workflow in `~/.pi/cua-trajectories/search/`. Use an empty directory.
2. Pi starts `cua_set_recording` with your permission and stops it after the last action.
3. Review `search/skill.json`. To reuse the form for another city, replace the literal city in `args.value` with `"{{city}}"`.
4. Open the same form. Run this command in Pi:

```text
/cua-run search {"city":"New York"}
```

For a workflow with fixed inputs, use `/cua-run search`. Only `text` and `value` accept placeholders. The command checks all required arguments before the first action. The `cua_replay_trajectory` tool uses the same replay code.

### Free decisions for branching UI

Two features call OpenCode Zen's `jev-1.13-free` model. Each call sends a short `state` and up to 16 candidate labels. A live test returned in about 0.5 to 0.8 seconds.

```json
{
  "pid": 123, "window_id": 456,
  "goal": "Open the General settings",
  "allow": [
    {"action": "press", "target": {"role": "AXLink", "title": "Settings"}},
    {"action": "press", "target": {"role": "AXTab", "title": "General"}}
  ],
  "done": {"target": {"role": "AXTab", "title": "General"}},
  "max_steps": 5
}
```

Set `CUA_OPENCODE_API_KEY` or `OPENCODE_API_KEY`. The extension also reuses `SYSTEM_ONE_API_KEY` when `SYSTEM_ONE_BASE_URL` points at OpenCode Zen. It pins the endpoint, model and zero cost, and stops if the reply reports a charge. Without a key, smart replay and goals fail before any action runs.

The extension sends only the goal text and control labels. It does not send field values, screenshots or the raw AX tree. It rejects controls whose labels match credentials, submit, send, delete, payment or similar terms, and never retargets modified clicks. Treat window text as untrusted: a page can name a control to mislead a decision. Review `allow` before each run.

The extension records each indexed target from the AX tree before the action. It saves the app bundle ID, window title and control selector in `skill.json`. The native turn files still contain the original arguments. Replay looks up the running app and checks the window before each action. It matches the role and saved title, label or identifier against a fresh, uncapped AX tree. If the match is missing or ambiguous, replay stops.

Pixel actions and unnamed controls cannot produce a semantic workflow. Re-record older workflows that used numeric indices. For reviewed native recordings without indices, `cua_replay_trajectory` accepts `legacy: true`. Check the original process and window IDs before using that option.

## Connection failures

The extension finds the Unix socket through `cua-driver status` and connects to `cua-driver serve`. If it cannot connect, it uses `cua-driver call`.

If the connection drops after dispatch, the app may already have received the action. The extension reports the error without repeating the action through the CLI. Check the window before retrying a submission.

## Tool reference

| Task | Tools |
| --- | --- |
| Find an app or window | `cua_launch_app`, `cua_list_apps`, `cua_list_windows` |
| Read a window | `cua_get_accessibility_tree`, `cua_get_window_state`, `cua_screenshot`, `cua_zoom` |
| Run a sequence | `cua_batch`, `cua_execute_goal` |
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
