import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const { values: options } = parseArgs({ options: { dist: { type: "string", multiple: true }, session: { type: "string" }, skill: { type: "string" }, json: { type: "boolean" }, env: { type: "string", multiple: true } } });
const values = { ...options };
for (const pair of values.env ?? []) {
	const at = pair.indexOf("=");
	process.env[pair.slice(0, at)] = pair.slice(at + 1);
}

function tokenizer() {
	const probe = spawnSync("python3", ["-I", "-c", "import tiktoken; tiktoken.get_encoding('o200k_base')"], { encoding: "utf8" });
	if (probe.status === 0) {
		return {
			name: "tiktoken o200k_base",
			count(texts) {
				const code = "import sys, json, tiktoken\ne = tiktoken.get_encoding('o200k_base')\nprint(json.dumps([len(e.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))";
				const out = spawnSync("python3", ["-I", "-c", code], { input: JSON.stringify(texts), encoding: "utf8", maxBuffer: 1 << 28 });
				if (out.status !== 0) throw new Error(out.stderr);
				return JSON.parse(out.stdout);
			},
		};
	}
	return { name: "chars/4 estimate (tiktoken not found)", count: (texts) => texts.map((t) => Math.ceil(t.length / 4)) };
}

const tok = tokenizer();
const plain = (schema) => JSON.parse(JSON.stringify(schema));
const declaration = (tool) => JSON.stringify({ name: tool.name, description: tool.description, parameters: plain(tool.parameters) });

async function extensionParts(dist) {
	const extension = (await import(pathToFileURL(join(dist, "extensions/cua-driver.js")).href)).default;
	const tools = [];
	extension({ registerTool: (t) => tools.push(t), registerCommand() {}, on() {} });
	const skillText = await readFile(values.skill ?? [join(dist, "SKILL.md"), join(dist, "../skills/pi-cua-driver/SKILL.md"), join(repo, "skills/pi-cua-driver/SKILL.md")].find(existsSync), "utf8");
	const front = /^---\n([\s\S]*?)\n---\n?/.exec(skillText);
	const body = front ? skillText.slice(front[0].length).trim() : skillText;
	const description = /description:\s*(.*)/.exec(front?.[1] ?? "")?.[1] ?? "";
	const rows = tools.map((t) => ({
		name: t.name,
		declared: (t.exposure ?? "direct") === "direct" && t.defaultActive !== false,
		declaration: declaration(t),
		snippet: t.promptSnippet ? `- ${t.name}: ${t.promptSnippet}\n` : "",
		guidelines: (t.promptGuidelines ?? []).map((g) => `- ${g}\n`).join(""),
	}));
	const skillMessage = `<skill name="pi-cua-driver" location="${join(repo, "skills/pi-cua-driver/SKILL.md")}">\nReferences are relative to ${join(repo, "skills/pi-cua-driver")}.\n\n${body}\n</skill>`;
	const skillListing = `  <skill>\n    <name>pi-cua-driver</name>\n    <description>${description}</description>\n    <location>${join(repo, "skills/pi-cua-driver/SKILL.md")}</location>\n  </skill>\n`;
	return { rows, skillMessage, skillListing };
}

function sum(list) { return list.reduce((a, b) => a + b, 0); }

async function measureExtension(dist) {
	const { rows, skillMessage, skillListing } = await extensionParts(dist);
	const texts = [skillMessage, skillListing];
	for (const r of rows) texts.push(r.declaration, r.snippet, r.guidelines);
	const counts = tok.count(texts);
	const tools = rows.map((r, i) => ({ name: r.name, declared: r.declared, declaration: counts[2 + i * 3], snippet: counts[3 + i * 3], guidelines: counts[4 + i * 3] }));
	const live = tools.filter((t) => t.declared);
	const totals = {
		tools_registered: tools.length,
		tools_declared: live.length,
		declarations: sum(live.map((t) => t.declaration)),
		snippets: sum(live.map((t) => t.snippet)),
		guidelines: sum(live.map((t) => t.guidelines)),
		skill_listing: counts[1],
		skill_message: counts[0],
	};
	totals.every_request = totals.declarations + totals.snippets + totals.guidelines + totals.skill_listing;
	totals.with_skill_loaded = totals.every_request + totals.skill_message;
	return { tools, totals };
}

async function measureSession(path) {
	const events = (await readFile(path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
	const messages = events.filter((e) => e.type === "message").map((e) => e.message);
	const system = messages.find((m) => m.role === "system" && m.sections);
	const declared = system.toolsAdded ?? [];
	const sections = Object.entries(system.sections);
	const decl = declared.map((t) => JSON.stringify(t));
	const own = (name) => name.startsWith("cua_");
	const rules = system.sections.rules ?? "";
	const ownGuidelines = new Set((values.ownGuidelines ?? []).map((g) => `- ${g}`));
	const ruleLines = rules.split("\n");
	const ownRules = ruleLines.filter((l) => ownGuidelines.has(l)).join("\n");
	const ownRuleCount = ruleLines.filter((l) => ownGuidelines.has(l)).length;
	const tools = system.sections.tools ?? "";
	const ownSnippets = tools.split("\n").filter((l) => /^- cua_/.test(l)).join("\n");
	const skills = system.sections.skills ?? "";
	const ownListing = /<skill>\s*<name>pi-cua-driver<\/name>[\s\S]*?<\/skill>/.exec(skills)?.[0] ?? "";
	const users = messages.filter((m) => m.role === "user").map((m) => (Array.isArray(m.content) ? m.content.map((c) => c.text ?? "").join("") : String(m.content)));
	const skillUser = users.find((u) => u.includes('<skill name="pi-cua-driver"')) ?? "";
	const texts = [...sections.map(([, v]) => v), ...decl, ownRules, ownSnippets, ownListing, skillUser];
	const counts = tok.count(texts);
	const section = Object.fromEntries(sections.map(([k], i) => [k, counts[i]]));
	const perTool = declared.map((t, i) => ({ name: t.name, tokens: counts[sections.length + i] }));
	const base = sections.length + declared.length;
	const [ownRulesT, ownSnippetsT, ownListingT, skillUserT] = counts.slice(base);
	const ownDecl = sum(perTool.filter((t) => own(t.name)).map((t) => t.tokens));
	const otherDecl = sum(perTool.filter((t) => !own(t.name)).map((t) => t.tokens));
	const turns = messages.filter((m) => m.role === "assistant").map((m) => ({ model: m.model, input: m.usage.input, cacheRead: m.usage.cacheRead, output: m.usage.output, durationMs: m.durationMs }));
	const firstTurnPrompt = turns[0] ? turns[0].input + turns[0].cacheRead : 0;
	const measured = sum(Object.values(section)) + ownDecl + otherDecl + skillUserT;
	return {
		section,
		guideline_lines_matched: ownRuleCount,
		declarations: { this_extension: ownDecl, others: otherDecl, count: declared.length, own_count: perTool.filter((t) => own(t.name)).length },
		this_extension: { declarations: ownDecl, snippets: ownSnippetsT, guidelines: ownRulesT, skill_listing: ownListingT, skill_message: skillUserT },
		measured_total: measured,
		provider_first_turn_input: firstTurnPrompt,
		unattributed: firstTurnPrompt - measured,
		perTool,
		turns,
	};
}

const report = { tokenizer: tok.name, builds: [] };
for (const dist of values.dist ?? [join(repo, "dist")]) {
	const parts = await extensionParts(resolve(dist));
	report.builds.push({ dist, ...(await measureExtension(resolve(dist))) });
	values.ownGuidelines ??= parts.rows.flatMap((r) => r.guidelines.split("\n").filter(Boolean).map((l) => l.slice(2)));
}
if (values.session) report.session = await measureSession(values.session);

if (values.json) {
	console.log(JSON.stringify(report, null, 1));
} else {
	console.log(`tokenizer: ${report.tokenizer}`);
	for (const e of report.builds) {
		console.log(`\n${e.dist}`);
		console.log("tool                           declared  decl  snippet  guidelines");
		for (const t of e.tools) console.log(`${t.name.padEnd(31)}${String(t.declared).padEnd(9)}${String(t.declaration).padStart(5)}${String(t.snippet).padStart(9)}${String(t.guidelines).padStart(12)}`);
		console.log(JSON.stringify(e.totals));
	}
	if (report.builds.length > 1) {
		const [a, b] = [report.builds[0].totals, report.builds.at(-1).totals];
		console.log(`\nevery request: ${a.every_request} -> ${b.every_request}; with the skill loaded: ${a.with_skill_loaded} -> ${b.with_skill_loaded}`);
	}
	if (report.session) {
		const s = report.session;
		console.log("session sections:", JSON.stringify(s.section));
		console.log("session declarations:", JSON.stringify(s.declarations));
		console.log("session this_extension:", JSON.stringify(s.this_extension));
		console.log(`session guideline lines matched to the first build: ${s.guideline_lines_matched}`);
		console.log(`session measured total ${s.measured_total}, provider-reported first turn input ${s.provider_first_turn_input}, unattributed ${s.unattributed}`);
	}
}
