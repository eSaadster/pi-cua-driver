# pi-cua-driver

[Pi](https://pi.dev) can fill in a form in a background macOS window while you keep typing in your editor. The extension uses [cua-driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) to target the app without moving your pointer.

Pi first reads the form without taking a screenshot. It can then fill two fields, click Search and check the results in one driver call.

## What changed

Pi can launch an app and read its controls in one call. `cua_launch_app` returns the process ID, selected window ID and initial Accessibility (AX) tree. The form example below uses those indices to fill two fields and click Search in one batch.

The extension sends a capped list of controls and nonempty static text. One Chrome snapshot fell from **12,585 to 1,068 tokens** (`o200k_base`). Pi sends the latest AX snapshot to the model and summarizes earlier snapshots. Your saved session history stays intact. macOS still walks the full tree.

Run `/cua-run search {"city":"London"}` to replay a saved workflow in TypeScript, with no model call. The extension resolves each saved control against the live AX tree and stops if the target is missing or ambiguous.

`cua_execute_goal` runs a navigation loop in one Pi call. It acts without a model call when only one approved control is visible, or when `ordered: true` identifies the next control. For an unresolved branch or opt-in smart replay of a renamed control, Pi can ask OpenCode Zen's free `jev-1.13-free` model to choose from up to 16 candidate labels.

`cua_execute_goal` can run an approved action and read the next AX tree in one driver request. Pi still checks the action before the driver runs it. If the app needs more time to show the next control, the extension can read the window again.

AX-only reads skip screenshot capture on supported drivers, over the socket and through the CLI fallback. AX reads and `cua_run_steps` observations never pass an image to the model; only `cua_screenshot` and explicit `som`/`vision` modes do.

On cua-driver 0.86.0, Pi uses the existing local socket for AX tools and explicit screenshots. In local tests, `get_config` was faster over this socket than over a v1 `session_begin` control stream. Pi doesn’t subscribe to live frames or use the shared-memory video ring.

Starting with 0.86, element tokens belong to the connection’s session and another read replaces the previous snapshot. Pi therefore opens one warm connection with one public `pi-cua-…` session and serializes its requests on 0.86. That keeps every token from a read valid for the action that follows it. On older drivers Pi keeps up to four idle connections, so concurrent reads can finish in any order. Pi disables the agent cursor for its session and clears reported legacy action delays. It never retries a dispatched action after a lost reply.

To time the local driver without GUI input, run `npm run build` and `node scripts/verify/socket-perf.mjs`. It reports median and p95 times for 100 warm `get_config` calls and bursts at widths 1 and 4. On 0.86 those bursts queue on the one session; older drivers send them on parallel sockets.

The [live benchmark](scripts/bench/README.md) reports end-to-end time for Chrome goals and breaks out model time.

### cua-driver 0.86 compatibility

Upstream 0.86 consolidated desktop tools and retired some older ones. The `cua_*` tool names and arguments in Pi stay the same; the extension translates them on the wire:

- `cua_right_click` and `cua_double_click` become `click` with `button:"right"` or `count:2`. `cua_hotkey` becomes `press_key` with its last key and the preceding modifiers. The same mapping applies inside `cua_run_steps`, where upstream only accepts `click`, `set_value`, `type_text`, `press_key`, `scroll` and `drag`.
- AX and screenshot reads use `include_accessibility_tree` and `include_screenshot`; `capture_mode` was removed upstream. AX-only reads still leave the screenshot out.
- A `cua_run_steps` observation asks for a full snapshot. Upstream refreshes its own snapshot between steps, so a default `since:"latest"` diff would be against an internal baseline the extension never showed the model and its indices would be unusable.
- The session cursor controls map to the consolidated `set_agent_cursor` and `get_agent_cursor_state`. `cua_get_cursor_position`, `cua_move_cursor`, `cua_get_screen_size` and `cua_zoom` have no 0.86 equivalent and return the driver’s unknown-tool refusal; they remain available through `PI_CUA_ALL_TOOLS=1` for older drivers.
- Recording compares canonical output paths, because 0.86 reports `/private/tmp/...` for a `/tmp/...` directory. Recorded skills still store selectors and replay through the same fresh-snapshot tokens.
- A modern CLI refusal exits non-zero and prints structured JSON on stdout. The fallback parses that as a tool error instead of losing the reason; inline CLI screenshots become image blocks.

### Loop overhead changes

- **Local choice before Zen.** `cua_execute_goal` first runs a deterministic scorer over the approved option labels. When the goal fully names one label and no other option is close (including the more-specific `General Settings` over `General` case), it acts without a Zen request. Ambiguous or partial matches still go to Zen.
- **Coalesced reads, cached parse.** Concurrent identical window reads join one in-flight driver request. A full AX reply reuses parsed nodes and signature when the window and exact text match an earlier full reply, even if the driver issued a new `snapshot_id`. Freshness and element tokens still come from the latest reply. Follow-up reads after a Zen decision and settle polls ask for `since:"latest"` diffs.
- **Readiness checks.** Pi checks daemon status immediately after launch instead of sleeping for two seconds. Ordered goals can wait up to 550 ms inside the action for a new, title-only button, link, heading or static text. Unordered goals can use the same wait for the final marker after their last approved action. Pi checks the returned tree locally; a native match alone never authorizes a click. An unmet expectation stops the goal unless the final condition is already true. For unsupported selectors or an intermediate loading tree, Pi still checks at 10, 30, 70, 130, 210, 310, 430 and 550 ms, skipping missed checks.
- **Safe pre-dispatch revalidation.** Inside `cua_execute_goal`, if the child refuses a stale snapshot token or index before sending input (`stale_before_dispatch`), Pi takes a fresh complete AX read of the same window. It proceeds only if the same approved selector is still unique, enabled and safe, then renews the token and runs Pi's nested policy again. One such retry is allowed per action; a second refusal stops with `dispatched:false`, and the old tree is marked stale. Duplicate, missing or unreadable targets stop without input. Lost replies and failed expectations are never retried.
- **Compiled replay.** A recorded skill's consecutive `cua_set_value` steps on one window resolve from one fresh snapshot and run in one `run_steps` driver request. Replay can use the full post-write observation for the next unique, enabled, non-sensitive selector on the same window. Incomplete, superseded or off-Space observations trigger a fresh read instead.
- **Actionable AX view.** `cua_get_window_state` and `cua_get_accessibility_tree` accept `view:"actionable"`, optional `goal`, and `include_static_text`. Controls are listed first (goal-matching labels first) and static text is omitted unless requested or named by `query`; the default `full` view is unchanged.
- **No blind post-action wait where a check replaces it.** On macOS the driver holds an action's reply for up to 300 ms (100 ms for an earlier step of `run_steps`) to report a window the action opened. The extension sends `post_action_wait:"none"` for every `cua_set_value`, for a `cua_run_steps` step that has its own `expect`, for a step followed by `wait_for`, and for a click followed by a same-window named target that waits for itself (no `nth` or zero timeout). A caller's own `post_action_wait` is kept, other actions keep the driver default, and the driver reports a window that opens later on the next action. If a driver refuses the argument, the call is sent once more without it and the argument is not added again in that session. `node scripts/verify/perf.mjs --forms --dist <old dist> --dist dist` compares the wait two builds ask for.
- **Stage timings.** Composite results include `details.timings_ms` with `total_ms` and per-stage `rpc`, `rpc.<tool>`, `driver` (when reported), `parse`, `compact`, `decision` and `settle` samples. `scripts/verify/perf.mjs` reports median per-stage times.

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

The package's skill is named `pi-cua-driver`; load it with `/skill:pi-cua-driver`. cua-driver installs its own skill named `cua-driver` (often linked into `~/.agents/skills`). That skill teaches the driver's raw CLI and MCP tool names, so in Pi it steers the model around the extension's guards. Pi keeps the first skill it finds with a given name, which is why this package's skill no longer uses that name. On session start and in `/cua-status`, the extension warns when such a skill is installed. It never changes your installed skills.

In Pi, run `/cua-status` to check the installation, daemon and permissions. Then try a read-only task:

> List the buttons in the current Finder window. Keep my editor in front and do not take a screenshot.

## Fill a form and check the result

Suppose a search form has fields for a city and a street. One `cua_launch_app` call returns `pid`, `window_id`, the window list and `tree_markdown`. Check the selected window title before acting. If the app has no window yet, use `cua_list_windows` instead of launching it again.

If the AX tree lists City as `[4]`, Street as `[5]` and Search as `[6]`, use `cua_run_steps` when you know what should appear:

```json
{
  "pid": 123,
  "window_id": 456,
  "steps": [
    {"tool": "set_value", "args": {"element_index": 4, "value": "London"}},
    {"tool": "set_value", "args": {"element_index": 5, "value": "Baker Street"}},
    {"tool": "click", "args": {"element_index": 6}, "expect": [{"role": "heading", "name": "Search results"}]}
  ]
}
```

Use the IDs and indices from your window. Each AX read replaces the index map for that window. `cua_set_value` replaces a field in one write. To insert text at the current selection, use `cua_type_text`.

**End the batch where the next action depends on the app.** For example, entering a city might open a list of suggestions. In that case, stop after the city field and read the AX tree again. A fixed `delay_ms` can give the app time to respond, but it cannot identify a new control.

If the street field rejects the write, the batch stops at step 2. The city stays in the form, and Pi does not click Search. The error includes the failed step and a fresh AX tree if the window is still accessible. Check the current values before retrying.

Check the returned observation before continuing. Use `cua_batch` instead when each child needs its own Pi policy check; it issues separate driver requests.

### Typing into terminals and custom-drawn apps

`cua_type_text` asks the driver to write through AX (`kAXSelectedText`) and falls back to synthesized keystrokes when the app does not support that write. Terminal emulators (Ghostty, Terminal, iTerm2, cmux, Warp, kitty, WezTerm) render their own text. They expose no AX text field to write into, and the driver can still answer that text was inserted when nothing reached the terminal. A successful `cua_type_text` or `cua_type_text_chars` result is therefore **not proof that text arrived**. The same applies to custom-drawn editors and canvas WebViews.

- Leave `delay_ms` unset or at the driver's default (30 ms) for terminal input. The extension no longer forces it to 0, because synthesized keystrokes sent in one burst are dropped by terminal apps. AX input fields ignore the delay.
- Confirm delivery with `cua_screenshot` before sending more text or a Return key. Do not retry a large prompt blindly. A terminal can receive it twice.
- Prefer the app's own CLI for terminals. In the failure that prompted this note, `cmux <directory>` opened the workspace correctly from a shell, while typing a long prompt into the cmux pane did not land. For a Claude Code or shell session, start it from the terminal's launch command or run it directly.
- If you do type into a terminal, click its pane first so it has keyboard focus. Keystrokes posted to a backgrounded terminal with no focused window are discarded, and the driver does not report an error.

### Find a control in a large window

The extension removes group wrappers and limits the displayed tree to six levels, 64 rows and 3,500 characters. If a control falls outside that limit, request a new AX read with a case-insensitive `query`:

```json
{"pid": 123, "window_id": 456, "query": "Street"}
```

The driver filters the result before the extension applies the display limits. Each read replaces the previous index map.

## Record, replay and repair an app workflow

A trajectory is a directory of recorded actions. **Recording saves input values, AX data and screenshots, even with video off.** Keep passwords and sensitive content out of recordings.

1. Ask Pi to record the form workflow in `~/.pi/cua-trajectories/search/`. Use an empty directory.
2. Pi starts `cua_set_recording` with your permission and stops it after the last action.
3. Review `search/skill.json`. To reuse the form for another city, replace the literal city in `args.value` with `"{{city}}"`.
4. Open the same form. Run this command in Pi:

```text
/cua-run search {"city":"New York"}
```

For a workflow with fixed inputs, use `/cua-run search`. Only `text` and `value` accept placeholders. The command checks all required arguments before the first action. The `cua_replay_trajectory` tool uses the same replay code.

The extension records each indexed target from the AX tree before the action. It saves the app bundle ID, window title and control selector in `skill.json`. The native turn files still contain the original arguments. Replay looks up the running app and checks the window before each action. It matches the role and saved title, label or identifier against a fresh, uncapped AX tree. If the match is missing or ambiguous, replay stops.

Pixel actions and unnamed controls cannot produce a semantic workflow. Re-record older workflows that used numeric indices. For reviewed native recordings without indices, `cua_replay_trajectory` accepts `legacy: true`. Check the original process and window IDs before using that option.

If an app update renames a control, add `--smart`: `/cua-run --smart search`. Smart replay sends up to 16 candidate control labels to Zen and asks which one matches the recorded control. It acts only on a decisive answer, re-reads the window before clicking, and never retargets sensitive or modified clicks. Exact matches never reach Zen.

## Run a branching goal in one call

Use `cua_execute_goal` when the next step depends on what the app shows. Approve exact controls up front and specify a local completion check. Use `ordered: true` for a known sequence. Zen is only needed when more than one approved control is visible and the order does not settle the choice.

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

Each approved action runs at most once. The loop stops at the step limit, on an undecided answer, or when no unique approved control is visible. A stale token refused before dispatch gets one fresh read and exact-target recheck; post-dispatch uncertainty is never retried. By default the loop returns the AX tree. If you only need proof of completion, set `success_observation: "receipt"` to get the verified selector and whether its value matched, without field values or the tree. Stops still return a tree for inspection.

With `ordered: true`, `parent.contains` can identify a control by another element in the same AX container. For example, this Finder action presses the disclosure triangle in the row that contains the `Projects` folder:

```json
{"action":"press","target":{"role":"AXDisclosureTriangle","parent":{"role":"AXRow","contains":{"role":"AXTextField","value":"Projects"}}}}
```

The container, identifying descendant, and target must each match once. The same selector works for `done.target`. Parent-relative goals use full AX snapshots and never call Zen.

Set `CUA_OPENCODE_API_KEY` or `OPENCODE_API_KEY` for decisions that need Zen. The extension also reuses `SYSTEM_ONE_API_KEY` when `SYSTEM_ONE_BASE_URL` points at OpenCode Zen.

### What reaches OpenCode

Only the goal text and control labels leave the machine. The extension never sends field values, screenshots or the raw AX tree. It pins the endpoint, model and zero cost, and stops if a reply reports a charge.

It rejects controls whose labels match credentials, submit, send, delete, payment or similar terms. Window text is untrusted: a page can name a control to mislead a decision. Review `allow` before each run.

## Unverified input, other Spaces and sends

These rules come from a failed Slack DM run on cua-driver 0.76.7. That run made 75 tool calls; the extension refused 10 inputs, and the model fell back to the raw CLI and screenshots.

- When the driver cannot confirm an input (`effect` `unverifiable`, `suspected_noop` or `partial`), the extension refuses the next input to that app until a read reconciles it. For a plain `unverifiable` result the input's own call takes those reads (at most 4, 250 ms apart) and returns the settled tree, so the model spends no turn on them; `suspected_noop`, `partial`, a lost reply and a failed read still wait for the model. A click whose driver summary names another role or label than the row the model chose is marked unverified and says so. A read of a window on the current Space reconciles at once; cua-driver 0.76 omits `on_current_space` for such windows. For an off-Space window, two reads after the input must show the same structure, with indices ignored, the last at least 250 ms after the input. A `since` read that answers "no change" (0.76.7 sends it as `tree_diff` only) counts when its baseline was read after the input.
- After 4 off-Space reads without agreement, the refusal tells the model to stop and ask the user to bring the window forward. The block never lifts on a timer.
- A reconciled input is not a successful one. The read says so. When a background click, key or hotkey leaves the window unchanged, the same call sends it once more in the foreground if the user has been idle for 3 s (never a send, once per input), and reports whether the window changed. A `cua_run_steps` step whose `expect` fails with the window unchanged is re-sent the same way. `PI_CUA_FOREGROUND=ask` or `never` turns this off. Routes that needed the foreground are kept per app, control type and Space in `~/.pi/cua-routes.json`.
- A `since` reply that names a control under another index than the carried rows drops those rows, so a stale index is refused before the click.
- `query` is applied by the extension, not sent to the driver: the read walks up to 2000 elements and is filtered locally. The driver's own filter cut lines out of multi-line values, and its filtered snapshots refused indices from other reads.
- `since:"latest"` is sent as the extension's own last snapshot of that window, so a diff merges onto the rows the model saw. A diff against another baseline (for example a CLI read) keeps only the rows it names.
- The extension never presses Return itself. After one send in a composer (Return without Shift, or a Send button), another send there waits for a later read that shows the composer changed. A `cua_run_steps` call may contain one send.
- A foreground or pixel click the model sets itself is a fallback the user must allow. One unconfirmed fallback click per target is allowed; the next is refused.
- Pi's bash tool may not run `cua-driver call`, except read-only calls such as `list_windows` or `get_config`. Set `PI_CUA_ALLOW_CLI=1` to allow it.

## Menus, scripts, on-screen text and the agent screen

These tools need a driver that offers the matching native tool (tested against cua-driver 0.86.0; the 0.76–0.85 contracts remain supported). On an older driver they say so and nothing runs.

- `cua_invoke_menu` runs one menu command by path and returns the window's tree. The app can come forward for a moment, so the call waits until the user has been idle for 3 s and is refused if they are busy. With `PI_CUA_FOREGROUND=ask` or `never` it needs `delivery_mode:"foreground"`. Commands named Send, Post, Publish or Submit are refused.
- `cua_run_script` runs JavaScript in the driver's sandbox against one window. The extension replaces the driver's API with a smaller one: controls are addressed by role and name, each match is checked before input, and sends, Return, line breaks and sensitive controls are refused. The model check covers these rules.
- `cua_screenshot` and `cua_find_text` accept an optional `region`, e.g. `{"x":100,"y":200,"width":400,"height":120}`. The driver still captures the window. Pi crops the PNG in memory before returning it (32 MP source limit) or filters OCR boxes to those entirely inside the region. Add the crop origin to image coordinates; OCR points are already window-relative. A failed crop never returns the full image.
- Pixel inputs need a fresh image or text capture of that window. Use them first in a plan, once per capture. Pi checks macOS HID idle time before dispatch and refuses if it cannot verify inactivity since capture. Foreground requests also require 3 s idle and no activity since the relevant observation, when available. These checks are system-wide and cannot interrupt a native call in progress. Ordinary background AX inputs do not probe idle time.
- `cua_find_text` returns recognised text with click points and sends no image to the model. It needs cua-driver's optional perception extension, whose icon model is AGPL-3.0. The extension never installs it.
- With consent, `cua_agent_screen` moves a window to a virtual display. It checks the window’s bounds if the driver cannot confirm placement. Close the screen even if the move was unverified. On `close` or session shutdown, the driver restores the windows and Pi reports any returns it cannot verify.
- `cua_launch_app` with a web URL waits for that page, up to 5 s, before it returns the tree. After a redirect to another site it returns within about 2 s.
- A read that the driver cut short says so, because a control missing from it may still exist.

## Connection failures

The extension finds the Unix socket through `cua-driver status` and connects to `cua-driver serve`. If it cannot connect, it uses the CLI, passing only flags listed in `cua-driver call --help` (older releases reject `--raw` and `--compact`; 0.86 uses structured output). A modern CLI refusal is parsed from stdout as a tool error. For tests, `CUADRIVER_SOCKET` overrides the socket passed to the CLI.

If the connection drops after dispatch, the app may already have received the action. The extension reports the error without repeating the action through the CLI. Check the window before retrying a submission.

## Tool reference

| Task | Tools |
| --- | --- |
| Find an app or window | `cua_launch_app`, `cua_list_apps`, `cua_list_windows` |
| Read a window | `cua_get_accessibility_tree`, `cua_get_window_state`, `cua_screenshot` |
| Run a sequence | `cua_batch`, `cua_run_steps`, `cua_execute_goal`, `cua_run_script` |
| Run a menu command | `cua_invoke_menu` |
| Find text missing from the AX tree | `cua_find_text` |
| Work off the user's screen | `cua_agent_screen` |
| Verify a window outcome | `cua_verify_state` |
| Click or scroll | `cua_click`, `cua_double_click`, `cua_right_click`, `cua_scroll` |
| Enter text or send keys | `cua_set_value`, `cua_type_text`, `cua_type_text_chars`, `cua_press_key`, `cua_hotkey` |
| Record or replay | `cua_set_recording`, `cua_replay_trajectory` |
| Check permissions | `cua_check_permissions` |

Every declared tool costs input tokens on every model request. These utility tools are registered only when Pi starts with `PI_CUA_ALL_TOOLS=1`:

| Task | Tools |
| --- | --- |
| Control the cursor overlay | `cua_set_agent_cursor_enabled`, `cua_set_agent_cursor_motion`, `cua_get_agent_cursor_state`, `cua_move_cursor` (last one retired in 0.86) |
| Check the display | `cua_get_screen_size`, `cua_get_cursor_position`, `cua_zoom` (retired in 0.86; kept for older drivers) |
| Configure the driver | `cua_get_config`, `cua_set_config`, `cua_get_recording_state` |

`node scripts/verify/prompt-tokens.mjs [--session <pi session .jsonl>]` counts the tokens the extension adds to each request (tool declarations, prompt snippets, guidelines and the skill) and, for a session log, splits its first request by source.

## Development

Use Node.js 20.6 or later. Run `npm install` to install dependencies. Run `npm run build` to compile TypeScript. `npm test` builds the project and runs the tests against mock daemons and CLIs for both the 0.86 contract and older reply shapes. The tests do not control real apps. Regression fixtures with cua-driver 0.76.7 reply shapes are in `tests/fixtures/`. `npm run verify` runs the bounded model check of the input rules (`scripts/verify/model-check.mjs`) and loads the extension through Pi's own loader. It also runs `scripts/verify/driver-tools.mjs`, which replays the failures these tools fix against a scripted driver; pass it another build's `dist` to compare.

## License

[MIT](LICENSE)
