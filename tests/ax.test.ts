import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextEvent } from "@mariozechner/pi-coding-agent";
import { compactAX, isDisabled, parseAX } from "../src/ax.js";
import { actionable } from "../src/decision-targets.js";
import { compactContext } from "../src/context.js";
import { resolveSelector } from "../src/trajectory.js";

test("compact AX removes wrappers and empty text while retaining indices, controls and values", () => {
	const tree = `- [1] AXWindow "Form"
  - [2] AXGroup
    - AXGenericElement
      - [3] AXStaticText = ""
      - [4] AXStaticText = "Library"
      - [11] AXButton "Save" (Save) [id=save actions=[press]]
      - [12] AXTextField (Find) = "London" [focused actions=[press]]
      - [13] AXLink "Guide"
      - [14] AXMenuItem "File"
      - [15] AXCheckBox "Published" [checked]
      - [16] AXImage`;
	const nodes = parseAX(tree);
	assert.equal(compactAX(nodes), `[4] AXStaticText = "Library"
[11] AXButton "Save" id=save
[12] AXTextField (Find) = "London" focused
[13] AXLink "Guide"
[14] AXMenuItem "File"
[15] AXCheckBox "Published" checked`);
	assert.equal(resolveSelector(nodes, { role: "AXButton", identifier: "save" }), 11);
	assert.equal(resolveSelector(nodes, { role: "AXTextField", label: "Find" }), 12);
	assert.throws(() => resolveSelector(nodes, { role: "AXButton", title: "File" }), /found 0/);
});

test("caps rendered depth and size but resolves selectors across the complete snapshot", () => {
	const tree = Array.from({ length: 201 }, (_, i) => `${"  ".repeat(i)}- [${i}] AXButton "Row${i}"`);
	tree.push('- [202] AXButton "Row0"');
	const nodes = parseAX(tree.join("\n"));
	const out = compactAX(nodes);
	assert.ok(out.length <= 3_500);
	assert.ok(out.split("\n").every((line) => line.search(/\S/) <= 12));
	assert.match(out, /truncated/);
	assert.doesNotMatch(out, /Row200/);
	assert.equal(compactAX(nodes, "roW200"), '[200] AXButton "Row200"');
	assert.throws(() => resolveSelector(nodes, { role: "AXButton", title: "Row0" }), /found 2/);
});

test("actionable view ranks goal-matching controls first and omits static text unless requested", () => {
	const tree = `- [1] AXWindow "Form"
  - [2] AXStaticText = "Saved London"
  - [3] AXButton "Cancel"
  - [4] AXButton "Save"
  - [5] AXTextField "City" = "London"
  - [6] AXLink "Help"`;
	const nodes = parseAX(tree);
	const ranked = compactAX(nodes, undefined, { view: "actionable", goal: "Save the form" });
	assert.match(ranked, /^# matching controls\n\[4\] AXButton "Save"\n# other controls/);
	assert.doesNotMatch(ranked, /Saved London|AXWindow/);
	assert.ok(ranked.indexOf('[4] AXButton "Save"') < ranked.indexOf('[3] AXButton "Cancel"'));
	assert.ok(ranked.includes('[5] AXTextField "City" = "London"'));
	// Static text is shown when explicitly requested.
	const withText = compactAX(nodes, undefined, { view: "actionable", goal: "Save", includeStaticText: true });
	assert.match(withText, /# text\n\[2\] AXStaticText = "Saved London"/);
	// A query is an explicit request for text too.
	const queried = compactAX(nodes, "saved", { view: "actionable" });
	assert.match(queried, /\[2\] AXStaticText = "Saved London"/);
	// Default full view is unchanged.
	assert.match(compactAX(nodes), /AXStaticText/);
});

test("only the newest CUA AX tree reaches the model, preserving errors and session history", () => {
	const messages = Array.from({ length: 10 }, (_, i) => ({
		role: "toolResult" as const, toolName: i === 0 ? "cua_launch_app" : i === 1 ? "cua_batch" : "cua_get_window_state",
		toolCallId: `call-${i}`, timestamp: i, isError: i === 1,
		content: [{ type: "text" as const, text: `snapshot-${i}` }],
		details: { pid: 100, window_id: 200, tree_markdown: `snapshot-${i}`, error: i === 1 ? "failed" : undefined },
		structuredContent: { tree_markdown: `snapshot-${i}` },
	}));
	const other = { ...messages[0], toolName: "unrelated" };
	const event: ContextEvent = { type: "context", messages: [...messages, other] };
	const compact = compactContext(event)!.messages;
	assert.equal(compact.length, 11);
	assert.doesNotMatch(JSON.stringify(compact.slice(0, 9)), /snapshot-/);
	assert.match(JSON.stringify(compact[1]), /failed/);
	assert.equal(compact[9], messages[9]);
	assert.equal(compact[10], other);
	assert.equal(messages[0].details.tree_markdown, "snapshot-0");
	assert.equal(compactContext({ type: "context", messages: compact }), undefined);
});

// Shape of the failed Slack run: a sidebar filter and a composer in one window.
const twoPane = `- [16] AXWindow "New message - Workspace - Slack" [actions=[raise]]
  - AXGroup "New message - Workspace - Slack"
    - [17] AXWebArea "New message - Workspace - Slack"
      - AXGroup (Workspace)
        - AXGroup (Home)
          - AXGroup (Home)
            - [45] AXButton (New message) [actions=[press]]
            - [46] AXTextField (Channel or user name) [placeholder="Find a conversation…" actions=[press]]
            - [48] AXOutline (Channels and direct messages)
              - [49] AXRow (Direct Messages) [actions=[press]]
                - [50] AXRow (Test User (active)) [actions=[press]]
      - AXGroup (New message)
        - [180] AXTextField (To) [placeholder="Add people" actions=[press]]
        - [205] AXTextArea (Message (no recipients selected)) [actions=[press]]
        - [206] AXButton (Send now) [enabled=false actions=[press]]`;

test("Slack-run bug: the sidebar filter and the To field are distinguishable, and a disabled Send is not actionable", () => {
	const nodes = parseAX(twoPane);
	const out = compactAX(nodes);
	assert.match(out, /AXGroup \(Home\)\n\s+\[45\] AXButton \(New message\)/);
	assert.match(out, /\[46\] AXTextField \(Channel or user name\) placeholder="Find a conversation…"/);
	assert.match(out, /AXOutline \(Channels and direct messages\)\n\s+\[49\] AXRow/);
	assert.match(out, /AXGroup \(New message\)\n\s+\[180\] AXTextField \(To\) placeholder="Add people"/);
	assert.match(out, /\[206\] AXButton \(Send now\) enabled=false/);
	// Unlabelled wrappers and the window-title web area stay out.
	assert.doesNotMatch(out, /AXWebArea|AXGroup "New message - Workspace/);
	const send = nodes.find((node) => node.index === 206)!;
	assert.equal(isDisabled(send), true);
	assert.equal(actionable(send), false);
	assert.equal(actionable(nodes.find((node) => node.index === 180)!), true);
	// A query keeps the container that explains where the match lives.
	assert.equal(compactAX(nodes, "Channel or user"), 'AXGroup (Workspace)\n  AXGroup (Home)\n    [46] AXTextField (Channel or user name) placeholder="Find a conversation…"');
	// A placeholder cannot fake a state.
	assert.equal(parseAX('- [7] AXButton (Go) [placeholder="disabled" actions=[press]]')[0].state, "");
});

test("X-run bug: values and titles that span lines keep their text, match a query and are not cut", () => {
	const tree = `- [0] AXWindow "Saad (@eSaadster) / X - Google Chrome"
  - [9] AXPopUpButton "UI Builder – Mockup Tool
Has access to this site" [actions=[press]]
  - AXGroup "Timeline: Saad’s posts"
    - [115] AXGroup "Pinned Saad Verified account @eSaadster Oct 27 islamabad-chalo.saad-is.here.now I shrank Islamabad into a tiny planet you can walk around in your browser 🇵🇰 Faisal Mosque, the Monument, the Margallas, a chai dhaba, and yes, loadshedding. No download. Just chalo. Embedded video Play Video. 20 seconds long 2 replies, 3 reposts, Reposted, 7 likes" [actions=[press]]
      - [113] AXPopUpButton "3 reposts. Reposted" [actions=[press]]
      - [125] AXLink "islamabad-chalo.saad-is.here.now" [actions=[press]]
      - [127] AXStaticText = "I shrank Islamabad into a tiny planet you can walk around in your browser 🇵🇰

Faisal Mosque, the Monument, the Margallas, a chai dhaba, and yes, loadshedding.

No download. Just chalo."
      - [128] AXButton "Play Video. 20 seconds long" [actions=[press]]
      - [140] AXStaticText = "I built pi-cua-driver so Pi can drive macOS apps in the background.

 A few numbers from testing:
- 0.32 ms vs. 46 ms median for the same driver call over a warm socket"
  - [22] AXTextArea "Post text" = "pi-cua-driver: drive macOS apps via the accessibility tree, not screenshots.

• Clicks by element index, no pixels
• Background only, no focus steal
• Verifies every action with a fresh AX read
• Never presses Return for you, and refuses a second send until the composer has changed, so nothing goes out twice

Written with it." [actions=[press]]`;
	const nodes = parseAX(tree);
	assert.deepEqual(nodes.map((node) => node.index), [0, 9, undefined, 115, 113, 125, 127, 128, 140, 22]);
	assert.equal(nodes[1].title, "UI Builder – Mockup Tool\nHas access to this site");
	assert.equal(compactAX(nodes, "Faisal Mosque"), 'AXGroup "Timeline: Saad’s posts"\n  [115] AXGroup "Pinned Saad Verified account @eSaadster Oct 27 islamabad-chalo.saad-is.here.now I shrank Islamabad into a tiny planet you can walk around in your browser 🇵🇰 Faisal Mosque, the Monument, the Margallas, a chai dhaba, and yes, loadshedding. No download. Just chalo. Embedded video Play Video. 20 seconds long 2 replies, 3 reposts, Reposted, 7 likes"\n    [127] AXStaticText = "I shrank Islamabad into a tiny planet you can walk around in your browser 🇵🇰\\n\\nFaisal Mosque, the Monument, the Margallas, a chai dhaba, and yes, loadshedding.\\n\\nNo download. Just chalo."');
	assert.ok(compactAX(nodes, "Posts").includes(`[115] AXGroup "Pinned Saad Verified account @eSaadster Oct 27 islamabad-chalo.saad-is.here.now I shrank Islamabad into a tiny planet you can walk around in your browser 🇵🇰 Faisal Mosque, the Monument, the Margallas, a chai dhaba, and yes, loadshedding. No download. Just chalo. Embedded video Play Video. 20 seconds long 2 replies, 3 reposts, Reposted, 7 likes"\n`));
	assert.match(compactAX(nodes), /\[115\] AXGroup "Pinned[^\n]*…\n/);
	const composer = compactAX(nodes).split("\n").find((line) => line.includes("[22] AXTextArea"))!;
	assert.ok(composer.length > 240);
	assert.match(composer, /= "pi-cua-driver: drive macOS apps[^\n]*Written with it\."$/);
	assert.match(compactAX(nodes), /\[128\] AXButton "Play Video\. 20 seconds long"/);
	assert.match(compactAX(nodes), /\[140\] AXStaticText = "I built[^\n]*warm socket"/);
	assert.equal(parseAX('- [1] AXButton "Odd " quote\n- [2] AXButton "Next"').length, 2);
});
