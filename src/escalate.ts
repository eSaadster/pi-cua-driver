import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { callTool } from "./client.js";
import { onClear } from "./windows.js";

const run = promisify(execFile);

export type ForegroundPolicy = "idle" | "ask" | "never";

export function foregroundPolicy(): ForegroundPolicy {
	const value = process.env.PI_CUA_FOREGROUND;
	return value === "never" || value === "ask" ? value : "idle";
}

export type Change = "strict" | "loose" | "changed" | "unknown";

export interface Attempt {
	tool: string;
	policy: ForegroundPolicy;
	foreground: boolean;
	send: boolean;
	composite: boolean;
	signalled: boolean;
	change: Change;
}

export const escalatable = new Set(["click", "press_key", "hotkey"]);

export function rung(attempt: Attempt): "none" | "ask" | "idle" {
	if (attempt.policy === "never" || attempt.foreground || attempt.send || attempt.composite || !escalatable.has(attempt.tool)) return "none";
	if (attempt.change !== "strict" && !(attempt.signalled && attempt.change === "loose")) return "none";
	if (attempt.tool !== "click" && !attempt.signalled) return "none";
	return attempt.policy;
}

export const idleNeededMs = 3_000;
const idleWaitMs = 5_000;

async function hidIdleMs(): Promise<number | undefined> {
	try {
		const { stdout } = await run("ioreg", ["-c", "IOHIDSystem", "-d", "4"], { timeout: 2_000, maxBuffer: 4 * 1024 * 1024 });
		const match = /"HIDIdleTime" = (\d+)/.exec(stdout);
		return match ? Number(match[1]) / 1e6 : undefined;
	} catch {
		return undefined;
	}
}

let idleProbe: () => Promise<number | undefined> = hidIdleMs;

export function setIdleProbe(probe?: () => Promise<number | undefined>): void {
	idleProbe = probe ?? hidIdleMs;
}

export async function userIdle(signal?: AbortSignal): Promise<boolean> {
	for (let waited = 0; ; waited += 500) {
		const idle = await idleProbe();
		if (idle === undefined) return false;
		if (idle >= idleNeededMs) return true;
		if (waited >= idleWaitMs) return false;
		await sleep(500, undefined, { signal });
	}
}

type Routes = Record<string, { route: "foreground"; wins: number }>;
let routes: Routes | undefined;
onClear(() => {
	routes = undefined;
	bundles.clear();
});

function routesPath(): string {
	return join(homedir(), ".pi", "cua-routes.json");
}

async function loadRoutes(): Promise<Routes> {
	if (routes) return routes;
	try {
		const parsed = JSON.parse(await readFile(routesPath(), "utf8"));
		routes = typeof parsed === "object" && parsed && !Array.isArray(parsed) ? parsed as Routes : {};
	} catch {
		routes = {};
	}
	return routes;
}

const bundles = new Map<number, string | undefined>();

async function bundleOf(pid: number, signal?: AbortSignal): Promise<string | undefined> {
	if (bundles.has(pid)) return bundles.get(pid);
	const listed = await callTool("list_apps", {}, { signal }).catch(() => undefined);
	const apps = listed && !listed.isError && Array.isArray(listed.details.apps) ? listed.details.apps as Array<{ pid?: number; bundle_id?: string }> : [];
	const bundle = apps.find((app) => app.pid === pid)?.bundle_id;
	bundles.set(pid, bundle);
	return bundle;
}

async function routeKey(pid: number, tool: string, role: string | undefined, offSpace: boolean, signal?: AbortSignal): Promise<string | undefined> {
	if (!role) return;
	const bundle = await bundleOf(pid, signal);
	return bundle ? `${bundle}|${tool}|${role}|${offSpace ? "other-space" : "current-space"}` : undefined;
}

async function save(known: Routes): Promise<void> {
	try {
		await mkdir(dirname(routesPath()), { recursive: true, mode: 0o700 });
		await writeFile(routesPath(), JSON.stringify(known, null, "\t") + "\n", { mode: 0o600 });
	} catch {
		return;
	}
}

export async function learnedForeground(pid: number, tool: string, role: string | undefined, offSpace: boolean, signal?: AbortSignal): Promise<boolean> {
	const known = await loadRoutes();
	if (!role || !Object.keys(known).length) return false;
	const key = await routeKey(pid, tool, role, offSpace, signal);
	return !!key && known[key]?.route === "foreground";
}

export async function rememberForeground(pid: number, tool: string, role: string | undefined, offSpace: boolean, signal?: AbortSignal): Promise<void> {
	const key = await routeKey(pid, tool, role, offSpace, signal);
	if (!key) return;
	const known = await loadRoutes();
	known[key] = { route: "foreground", wins: (known[key]?.wins ?? 0) + 1 };
	await save(known);
}

export async function forgetForeground(pid: number, tool: string, role: string | undefined, offSpace: boolean, signal?: AbortSignal): Promise<void> {
	const key = await routeKey(pid, tool, role, offSpace, signal);
	const known = await loadRoutes();
	if (!key || !known[key]) return;
	delete known[key];
	await save(known);
}
