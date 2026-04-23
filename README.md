# @injaneity/pi-cua-driver

CUA Driver computer-use tools for [Pi](https://pi.dev) — drive native macOS apps **in the background** without stealing focus, cursor, or Space.

Built on top of [cua-driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) from the [CUA project](https://cua.ai).

## What it does

- **Background automation** — click, type, scroll, and interact with any macOS app without it coming to the foreground
- **No cursor warp** — the user's real cursor stays where it is
- **AX + pixel addressing** — use element_index for reliable AX-dispatched actions, or pixel coordinates for canvas/WebView surfaces
- **Per-pid event routing** — all keyboard and mouse events go to the named process, never leak to the frontmost app
- **30+ tools** — screenshot, click, type, scroll, hotkey, launch_app, list_windows, get_window_state, recording, and more

## Prerequisites

1. Install cua-driver:
   ```bash
   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"
   ```

2. Grant Accessibility and Screen Recording permissions to `CuaDriver.app` in System Settings → Privacy & Security.

## Install

```bash
pi install git:github.com/injaneity/pi-cua-driver
```

Or for project-local install:
```bash
pi install -l git:github.com/injaneity/pi-cua-driver
```

## Tools

| Tool | Description |
|------|-------------|
| `cua_screenshot` | Raw window screenshot (PNG) |
| `cua_get_window_state` | Snapshot AX tree + screenshot (som/ax/vision modes) |
| `cua_get_accessibility_tree` | AX tree only (no screenshot) |
| `cua_click` | Click by element_index or pixel coordinates |
| `cua_right_click` | Right-click by element_index or pixel |
| `cua_double_click` | Double-click by element_index or pixel |
| `cua_type_text` | Type text via AXSelectedText |
| `cua_type_text_chars` | Type text via CGEvent keystrokes (Unicode-safe) |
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
| `cua_get_window_state` | Snapshot window (AX tree + screenshot) |

## How it works

The extension shells out to the `cua-driver` CLI for each tool call. The daemon (`cua-driver serve`) manages the element_index cache and agent cursor overlay. The extension automatically checks for the daemon on session start.

## License

MIT
