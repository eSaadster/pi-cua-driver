# Agent-screen live test (macOS)

On an unlocked desktop with a running `cua-driver` (0.86+) and Accessibility permission, run:

```sh
npm run build
node scripts/verify/agent-screen.mjs --allow-virtual-display
```

This creates a temporary virtual display and two disposable AppKit windows. Keep the keyboard and mouse idle during the check. The runner moves only the target window, then checks the round trip against independent WindowServer bounds. It also checks the sibling's identity, bounds, and minimized state, plus the frontmost app and activation notifications. It closes the agent screen before stopping the fixture, including on an interrupted test or an assertion failure.

`AgentScreenHost.swift` builds with `swiftc -swift-version 6 -parse-as-library`. The host prints one JSON object per line. It accepts `state [display-id]`, `resize target|sibling WIDTH HEIGHT`, `minimize target|sibling`, and `hang SECONDS` (up to three seconds, with separate blocking/unblocked replies). Only the round-trip test currently uses it; `resize`, `minimize`, and `hang` are available for future live regressions.
