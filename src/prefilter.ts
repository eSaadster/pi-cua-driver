// Local, deterministic pre-scorer for approved goal options. It only ranks
// option labels the model was already allowed to pick; it never invents an
// id, a value or a target. When its best option is not clearly ahead, the
// caller falls back to the existing Zen decision. This removes a network
// decision for the common "the goal names exactly one approved control" case.

export interface LocalOption {
	id: string;
	label: string;
}

export interface LocalPick {
	choice: string;
	score: number;
	runnerUp: number;
	margin: number;
	/** Human-readable reason, for traces and tests. */
	reason: string;
}

const ACTION_PREFIX = /^(set_value|set value|press|click|type_text|type|choose|select)\b[\s:,-]*/i;
const STOP = new Set([
	"a", "an", "the", "to", "on", "in", "of", "for", "and", "or", "then", "please", "my", "your", "it",
	"this", "that", "is", "are", "be", "with", "from", "at", "as", "by", "into", "onto", "its",
	// GUI scaffolding words: they describe how to act, not which control.
	"open", "press", "click", "choose", "select", "set", "fill", "enter", "type", "write", "tap", "hit",
	"activate", "follow", "go", "navigate", "button", "link", "tab", "field", "control", "option", "value",
]);

const PRESS_VERBS = new Set(["press", "click", "choose", "select", "open", "tap", "hit", "activate", "follow"]);
const SET_VERBS = new Set(["set", "fill", "enter", "type", "write", "put", "change", "update", "replace", "assign", "clear"]);

function stem(word: string): string {
	return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/** Lowercase, strip diacritics, join Wi-Fi/e-mail-style hyphens, stem plurals, drop scaffolding. */
export function goalTokens(text: string): string[] {
	return text
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/([a-z0-9])[-_']([a-z0-9])/g, "$1$2")
		.split(/[^a-z0-9]+/)
		.filter(Boolean)
		.map(stem)
		.filter((word) => word && !STOP.has(word));
}

interface OptionScore {
	id: string;
	tokens: Set<string>;
	score: number;
	coverage: number;
}

function selectorText(core: string): string {
	const trimmed = core.trim();
	if (!trimmed.startsWith("{")) return trimmed;
	try {
		const data = JSON.parse(trimmed) as Record<string, unknown>;
		// goal.ts labels options with labelOf(selector): {role,title,label,identifier}.
		// Score the human name, not the JSON keys shared by every option.
		const parts = ["title", "label", "identifier"].map((key) => data[key]).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
		if (parts.length) return parts.join(" ");
		if (typeof data.role === "string") return data.role.replace(/^AX/, "");
	} catch {
		// Not JSON: score the literal label.
	}
	return trimmed;
}

function actionOf(label: string): { kind: "press" | "set_value" | ""; core: string } {
	const match = ACTION_PREFIX.exec(label.trim());
	if (!match) return { kind: "", core: selectorText(label) };
	const kind = /^set/i.test(match[1]) ? "set_value" : "press";
	return { kind, core: selectorText(label.trim().slice(match[0].length)) };
}

function scoreOption(option: LocalOption, goal: Set<string>, rawGoal: string[]): OptionScore {
	const { kind, core } = actionOf(option.label);
	const tokens = new Set(goalTokens(core));
	if (!tokens.size) return { id: option.id, tokens, score: 0, coverage: 0 };
	let matched = 0;
	for (const token of tokens) if (goal.has(token)) matched++;
	const coverage = matched / tokens.size;
	if (coverage === 0) return { id: option.id, tokens, score: 0, coverage };
	// Partial labels never score near a complete one. A complete label scores
	// 1 plus a tiny action-agreement bonus that cannot by itself separate two
	// complete labels (the margin bar below is much larger).
	let score = coverage === 1 ? 1 : coverage * 0.55;
	const verbs = kind === "set_value" ? SET_VERBS : kind === "press" ? PRESS_VERBS : undefined;
	const hint = verbs ? rawGoal.some((word) => verbs.has(word)) : false;
	if (coverage === 1 && hint) score += 0.05;
	return { id: option.id, tokens, score, coverage };
}

/** Score every option against the goal. Exported for traces and unit tests. */
export function scoreOptions(goal: string, options: LocalOption[]): Array<{ id: string; score: number; coverage: number }> {
	const goalWords = goal.normalize("NFKC").toLowerCase().replace(/([a-z0-9])[-_']([a-z0-9])/g, "$1$2").split(/[^a-z0-9]+/).filter(Boolean);
	const goalSet = new Set(goalTokens(goal));
	return options.map((option) => {
		const { score, coverage } = scoreOption(option, goalSet, goalWords);
		return { id: option.id, score, coverage };
	});
}

/** A score margin that has served the Zen path well (winner 0.85+ and 0.30 ahead). */
export const LOCAL_MIN_SCORE = 1;
export const LOCAL_MIN_MARGIN = 0.35;

/**
 * Pick an approved option when the goal names its label completely and no other
 * option comes close. Returns undefined for ties, partial matches, duplicate
 * labels or multiple fully named options, so the caller asks the model instead.
 */
export function pickLocal(goal: string, options: LocalOption[]): LocalPick | undefined {
	if (options.length < 2) return undefined;
	if (new Set(options.map(({ id }) => id)).size !== options.length) return undefined;
	const rawGoal = goal.normalize("NFKC").toLowerCase().replace(/([a-z0-9])[-_']([a-z0-9])/g, "$1$2").split(/[^a-z0-9]+/).filter(Boolean);
	const goalSet = new Set(goalTokens(goal));
	let scored = options.map((option) => scoreOption(option, goalSet, rawGoal));
	// "General" is dominated by "General Settings" when both labels are fully
	// named in the goal: the longer label is the more specific target.
	const complete = scored.filter((option) => option.coverage === 1);
	const dominated = new Set<string>();
	for (const a of complete) {
		for (const b of complete) {
			if (a.id === b.id) continue;
			if (b.tokens.size > a.tokens.size && [...a.tokens].every((token) => b.tokens.has(token))) dominated.add(a.id);
		}
	}
	if (dominated.size) scored = scored.filter((option) => !dominated.has(option.id));
	// Duplicate labels are indistinguishable even if both fully match.
	const sorted = [...scored].sort((a, b) => b.score - a.score);
	const winner = sorted[0];
	if (!winner || winner.score < LOCAL_MIN_SCORE) return undefined;
	const runnerUp = sorted[1]?.score ?? 0;
	if (sorted.filter((option) => option.score === winner.score).length > 1) return undefined;
	const margin = winner.score - runnerUp;
	if (margin < LOCAL_MIN_MARGIN) return undefined;
	return {
		choice: winner.id,
		score: winner.score,
		runnerUp,
		margin,
		reason: `local: label fully named in goal; margin ${margin.toFixed(2)}`,
	};
}
