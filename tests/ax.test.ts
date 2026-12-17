import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextEvent } from "@mariozechner/pi-coding-agent";
import { compactAX, parseAX } from "../src/ax.js";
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
