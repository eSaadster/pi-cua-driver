import assert from "node:assert/strict";
import { test } from "node:test";
import { pickLocal, scoreOptions } from "../src/prefilter.js";

test("local scorer picks the only approved option fully named by the goal", () => {
	const options = [
		{ id: "a0", label: "set_value City" },
		{ id: "a1", label: "press Continue" },
	];
	const pick = pickLocal("Set the city to London", options);
	assert.equal(pick?.choice, "a0");
	assert.ok(pick!.margin >= 0.35);
	// A label that only shares a word partially is not enough.
	const partial = pickLocal("Set the city", [
		{ id: "a0", label: "press General Settings" },
		{ id: "a1", label: "press Continue" },
	]);
	assert.equal(partial, undefined);
});

test("the more specific of two nested labels wins; two full labels stay ambiguous", () => {
	assert.equal(pickLocal("Open the General settings", [
		{ id: "a0", label: "press General" },
		{ id: "a1", label: "press General Settings" },
	])?.choice, "a1");
	// Both are fully named and neither contains the other: ask the model.
	assert.equal(pickLocal("Open Settings then Help", [
		{ id: "a0", label: "press Settings" },
		{ id: "a1", label: "press Help" },
	]), undefined);
});

test("local scorer returns nothing for unrelated, duplicate or single options", () => {
	assert.equal(pickLocal("Reach the fixture end", [
		{ id: "a0", label: "press Continue to Options" },
		{ id: "a1", label: "press Open Review" },
	]), undefined);
	assert.equal(pickLocal("Open Settings", [
		{ id: "a0", label: "press Settings" },
		{ id: "a1", label: "press Settings" },
	]), undefined);
	assert.equal(pickLocal("Open Settings", [{ id: "a0", label: "press Settings" }]), undefined);
	// Plurals and joined hyphens are normalised.
	assert.equal(pickLocal("Open Wi-Fi settings", [
		{ id: "a0", label: "press Wi-Fi Settings" },
		{ id: "a1", label: "press Bluetooth" },
	])?.choice, "a0");
});

test("scoreOptions reports complete versus partial coverage for traces", () => {
	const scores = scoreOptions("Set the city to London", [
		{ id: "a0", label: "set_value City" },
		{ id: "a1", label: "press City Guide" },
	]);
	assert.equal(scores[0].coverage, 1);
	assert.equal(scores[1].coverage, 0.5);
	assert.ok(scores[0].score > scores[1].score);
});
