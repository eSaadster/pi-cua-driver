# cua-driver hypotheses (not worked around here)

Seen in a failed Slack DM run on cua-driver 0.76.7 (Electron, window on another Space). These are hypotheses for the driver, not fixed in this extension. Nothing has been filed upstream.

1. **Foreground click with an element token still uses AXPress.** `click({element_token, delivery_mode:"foreground"})` brought the window forward but reported `Performed AXPress` and selected nothing in an Electron outline row. Expected: on web content, click the element's frame with a real pointer event, or refuse with a route mismatch.
2. **Off-Space AX lag.** Reads right after an input showed the old value; a later read showed the input applied, so a retry duplicated text. Expected: an opt-in post-input settle (stable tree across two reads) or `settled:false` in the reply. The extension now blocks the next input until reads agree (see `src/windows.ts`), but cannot make the tree fresh.
3. **Foreground hold across run_steps.** Unconfirmed whether a foreground `run_steps` keeps the window active between steps, so a selection (cmd+a, then typing) survives. Needs a driver answer before relying on it.
