# @eSaadster/pi-cua-driver

CUA Driver computer-use tools for [Pi](https://pi.dev) — drive native macOS apps **in the background** without stealing focus, cursor, or Space.

Built on top of [cua-driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) from the [CUA project](https://cua.ai).

## What it does

- **Background automation** — click, type, scroll, and interact with any macOS app without it coming to the foreground
- **No cursor warp** — the user's real cursor stays where it is
- **AX + pixel addressing** — use element_index for reliable AX-dispatched actions, or pixel coordinates for canvas/WebView surfaces
- **Per-pid event routing** — all keyboard and mouse events go to the named process, never leak to the frontmost app
- **Batched actions**: run a sequence of GUI actions in one Pi call, with no delay by default

## Prerequisites

1. Install cua-driver:
   ```bash
   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"
   ```

2. Grant Accessibility and Screen Recording permissions to `CuaDriver.app` in System Settings → Privacy & Security.

## Install

```bash
pi install git:github.com/eSaadster/pi-cua-driver
```

Or for project-local install:
```bash
pi install -l git:github.com/eSaadster/pi-cua-driver
```

## Tools

| Tool | Description |
|------|-------------|
| `cua_get_accessibility_tree` | Read a window's AX tree and populate clickable indices without a screenshot |
| `cua_get_window_state` | Read window state (`mode` defaults to `ax`) |
| `cua_screenshot` | Capture a PNG if the target AX tree is empty |
| `cua_batch` | Run ordered GUI actions and return the current AX tree on failure |
| `cua_click` | Click by element_index or pixel coordinates |
| `cua_right_click` | Right-click by element_index or pixel |
| `cua_double_click` | Double-click by element_index or pixel |
| `cua_type_text` | Type text via AXSelectedText |
| `cua_type_text_chars` | Compatibility input for drivers with automatic keystroke fallback |
| `cua_set_value` | Set field/slider value directly via AX |
| `cua_press_key` | Press a key (with optional focus) |
| `cua_hotkey` | Send modifier combo (e.g. Cmd+C) |
| `cua_scroll` | Scroll by direction/amount |
| `cua_move_cursor` | Move cursor to position |
| `cua_launch_app` | Launch app by bundle_id or name (hidden, idempotent) |
| `cua_list_apps` | List running/installed apps |
| `cua_list_windows` | List windows for a pid |
| `cua_get_cursor_position` | Get current cursor position |
| `cua_get_screen_size` | Get screen dimensions |
| `cua_get_config` | Get driver config |
| `cua_set_config` | Set driver config (capture_mode, etc.) |
| `cua_check_permissions` | Check Accessibility/Screen Recording grants |
| `cua_set_recording` | Start/stop trajectory recording |
| `cua_get_recording_state` | Check recording status |
| `cua_replay_trajectory` | Replay a recorded trajectory |
| `cua_set_agent_cursor_enabled` | Toggle agent cursor overlay |
| `cua_set_agent_cursor_motion` | Configure cursor animation |
| `cua_get_agent_cursor_state` | Get cursor overlay state |
| `cua_zoom` | Zoom in/out on a region |

## Batch a stable sequence

Read `cua_get_accessibility_tree` first. Use the returned indices and the same `pid` and `window_id` in `cua_batch`:

```json
{
  "pid": 123,
  "window_id": 456,
  "actions": [
    {"tool": "cua_click", "args": {"element_index": 4}},
    {"tool": "cua_set_value", "args": {"element_index": 5, "value": "hello"}},
    {"tool": "cua_press_key", "args": {"key": "return"}}
  ]
}
```

Actions can supply their own target IDs. `delay_ms` sets the pause between actions and defaults to `0`. Split the batch when the UI changes and you need new indices. A failure stops execution and reports the one-based step, error and current AX tree if available. Earlier actions are not rolled back.

## App skills

Store reusable trajectories under `~/.pi/cua-trajectories/`. Record only with permission: the driver saves inputs, AX data and screenshots. `cua_replay_trajectory` runs a trusted workflow without model calls between actions. Verify the starting state and targets first. Recordings omit AX reads, and indices can change between sessions.

## Transport

The extension discovers the Unix socket with `cua-driver status` and reuses a connection to `cua-driver serve`. It falls back to `cua-driver call` if it cannot connect. After sending an action, it never retries through the CLI because the action might already have run.

## Development

Run `npm run build` to compile TypeScript. Run `npm test` to build and test against a local mock daemon and CLI without controlling real apps.

## License

MIT
