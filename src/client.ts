import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { callDaemon, closeDaemonConnection } from "./daemon.js";
import { timed } from "./metrics.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CuaResult {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
	structuredContent?: Record<string, unknown>;
	details: Record<string, unknown>;
	isError?: boolean;
}

export interface DaemonStatus {
	running: boolean;
	socketPath?: string;
}

// ---------------------------------------------------------------------------
// CLI discovery
// ---------------------------------------------------------------------------

let cachedCliPath: string | null = null;

/**
 * Resolve the cua-driver binary path. Searches:
 * 1. Cached value
 * 2. CUADRIVER_PATH env var
 * 3. $PATH lookup via `which cua-driver`
 */
export async function resolveCliPath(): Promise<string> {
	if (cachedCliPath) return cachedCliPath;

	if (process.env.CUADRIVER_PATH) {
		cachedCliPath = process.env.CUADRIVER_PATH;
		return cachedCliPath;
	}

	try {
		const { stdout } = await execFileAsync("which", ["cua-driver"], {
			timeout: 5000,
		});
		cachedCliPath = stdout.trim();
		return cachedCliPath;
	} catch {
		// The upstream installer symlinks here by default. Pi sessions launched
		// from GUI shells may not include ~/.local/bin on PATH, so use this
		// fallback before reporting that cua-driver is missing.
		const defaultLocalPath = `${process.env.HOME}/.local/bin/cua-driver`;
		try {
			await execFileAsync(defaultLocalPath, ["--version"], { timeout: 5000 });
			cachedCliPath = defaultLocalPath;
			return cachedCliPath;
		} catch {
			throw new Error(
				"cua-driver not found on $PATH or ~/.local/bin. Install it first, or set CUADRIVER_PATH:\n" +
				'/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"',
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Core exec
// ---------------------------------------------------------------------------

let daemonStatus: Promise<DaemonStatus> | undefined;
let discovering: Promise<DaemonStatus> | undefined;
let retryDiscoveryAt = 0;

/** Use the daemon directly when available. Never retry an action after dispatch. */
export async function callTool(
	toolName: string,
	args: Record<string, unknown> | undefined,
	options?: { signal?: AbortSignal; timeout?: number; raw?: boolean },
): Promise<CuaResult> {
	// Record both the total driver time and the per-tool split for the active
	// composite call (goal, read, batch, replay). No active trace: no overhead.
	return timed("rpc", () => timed(`rpc.${toolName}`, () => callToolInner(toolName, args, options)));
}

async function callToolInner(
	toolName: string,
	args: Record<string, unknown> | undefined,
	options?: { signal?: AbortSignal; timeout?: number; raw?: boolean },
): Promise<CuaResult> {
	options?.signal?.throwIfAborted();
	const status = await (daemonStatus ?? getDaemonStatus());
	if (status.running && status.socketPath) {
		const result = await callDaemon(status.socketPath, toolName, args, options);
		if (result !== undefined) return normalizeResult(result, options?.raw);
	}
	// Rediscover a daemon that started later without probing on every CLI call.
	if (Date.now() >= retryDiscoveryAt) daemonStatus = undefined;

	const cli = await resolveCliPath();
	const flags = await cliFlags(cli);
	if (toolName === "get_window_state" && args?.capture_mode === "ax" && !args.screenshot_out_file &&
		args.include_screenshot === undefined && await cliSupportsIncludeScreenshot(cli)) {
		args = { ...args, include_screenshot: false };
	}
	// Without an explicit object, some CLI versions wait for JSON on stdin.
	const cliArgs = ["call", toolName, JSON.stringify(args ?? {})];
	if (options?.raw && flags.raw) cliArgs.push("--raw");
	if (flags.compact) cliArgs.push("--compact");

	const { stdout, stderr } = await execFileAsync(cli, cliArgs, {
		signal: options?.signal,
		timeout: options?.timeout ?? 30_000,
		maxBuffer: 50 * 1024 * 1024, // 50 MB — large screenshots
		env: { ...process.env },
	});

	if (stderr && stderr.includes("error")) {
		// cua-driver exits non-zero on tool errors, but log stderr just in case
		console.error(`cua-driver ${toolName} stderr: ${stderr}`);
	}

	return normalizeResult(JSON.parse(stdout.trim()), options?.raw);
}

let flagProbe: Promise<{ raw: boolean; compact: boolean }> | undefined;
let screenshotProbe: Promise<boolean> | undefined;

function cliFlags(cli: string) {
	flagProbe ??= execFileAsync(cli, ["call", "--help"], { timeout: 5_000 })
		.then(({ stdout, stderr }) => ({ raw: /--raw\b/.test(stdout + stderr), compact: /--compact\b/.test(stdout + stderr) }))
		.catch(() => ({ raw: false, compact: false }));
	return flagProbe;
}

function cliSupportsIncludeScreenshot(cli: string): Promise<boolean> {
	screenshotProbe ??= cliFlags(cli).then(({ compact }) => execFileAsync(cli, ["call", "get_config", "{}", ...(compact ? ["--compact"] : [])], { timeout: 10_000 }))
		.then(({ stdout }) => {
			const parsed = JSON.parse(stdout.trim());
			const config = parsed?.structuredContent ?? parsed;
			return typeof config?.get_window_state === "object" && config.get_window_state !== null;
		})
		.catch(() => false);
	return screenshotProbe;
}

export function resetCliProbes(): void {
	flagProbe = undefined;
	screenshotProbe = undefined;
}

// The socket returns MCP CallTool.Result. The CLI usually unwraps structuredContent.
function normalizeResult(parsed: unknown, raw = false): CuaResult {
	if (typeof parsed !== "object" || parsed === null) {
		return { content: [{ type: "text", text: String(parsed) }], details: {}, isError: false };
	}
	const result = parsed as Partial<CuaResult>;
	if (Array.isArray(result.content) && (raw || result.isError || !result.structuredContent)) {
		return {
			content: result.content,
			structuredContent: result.structuredContent,
			details: result.structuredContent ?? {},
			isError: result.isError ?? false,
		};
	}
	const details = result.structuredContent ?? (parsed as Record<string, unknown>);
	return {
		content: [{ type: "text", text: JSON.stringify(details) }],
		structuredContent: details,
		details,
		isError: result.isError ?? false,
	};
}

/**
 * Call a cua-driver management subcommand (serve, stop, status, list-tools, etc.)
 */
export async function runCommand(
	subcommand: string,
	args: string[] = [],
	options?: { signal?: AbortSignal; timeout?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const cli = await resolveCliPath();

	try {
		const result = await execFileAsync(cli, [subcommand, ...args], {
			signal: options?.signal,
			timeout: options?.timeout ?? 15_000,
			maxBuffer: 10 * 1024 * 1024,
		});
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: 0,
		};
	} catch (err: unknown) {
		const error = err as { stdout?: string; stderr?: string; code?: string };
		return {
			stdout: error.stdout ?? "",
			stderr: error.stderr ?? "",
			exitCode: error.code === "ENOENT" ? 127 : 1,
		};
	}
}

// ---------------------------------------------------------------------------
// Daemon lifecycle
// ---------------------------------------------------------------------------

/**
 * Check if the cua-driver daemon is running.
 */
export function getDaemonStatus(): Promise<DaemonStatus> {
	if (discovering) return discovering;
	retryDiscoveryAt = Date.now() + 5_000;
	discovering = readDaemonStatus().finally(() => { discovering = undefined; });
	daemonStatus = discovering;
	return discovering;
}

async function readDaemonStatus(): Promise<DaemonStatus> {
	const { stdout, exitCode } = await runCommand("status");
	if (exitCode !== 0) {
		return { running: false };
	}
	try {
		const parsed = JSON.parse(stdout.trim());
		return {
			running: Boolean(parsed.running || parsed.status === "running"),
			socketPath: parsed.socket_path ?? parsed.socketPath,
		};
	} catch {
		// cua-driver 0.5.x prints a human-readable status even with --json.
		const socketPath = /^\s*socket:\s*(\/[^\r\n]+)/m.exec(stdout)?.[1].trim();
		return { running: !/not running/i.test(stdout), socketPath };
	}
}

/**
 * Ensure the cua-driver daemon is running. Starts it if needed.
 * The daemon is required for element_index workflows (caches AX state).
 */
export async function ensureDaemonRunning(ctx: ExtensionContext): Promise<boolean> {
	const status = await getDaemonStatus();
	if (status.running) return true;

	// Start daemon: open -n -g -a CuaDriver --args serve
	// The -g flag prevents activation (no focus steal)
	const cli = await resolveCliPath();

	// Prefer launching via `open` for TCC attribution
	try {
		const child = execFileAsync("open", ["-n", "-g", "-a", "CuaDriver", "--args", "serve"], {
			timeout: 10_000,
		});
		await child;
	} catch {
		// Fallback: direct CLI serve in background
		try {
			const child = execFileAsync(cli, ["serve"], {
				timeout: 10_000,
			});
			await child;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			ctx.ui.notify(`Failed to start cua-driver daemon: ${msg}`, "error");
			return false;
		}
	}

	return waitForDaemon(getDaemonStatus);
}

// A background launch can return before the socket is bound. Stop as soon as
// status confirms readiness, with a final check at the old two-second deadline.
export async function waitForDaemon(probe: () => Promise<DaemonStatus>): Promise<boolean> {
	const deadline = performance.now() + 2_000;
	for (let delay = 25; ; delay = Math.min(delay * 2, 400)) {
		if ((await probe()).running) return true;
		const remaining = deadline - performance.now();
		if (remaining <= 0) return false;
		await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
	}
}

/**
 * Stop the cua-driver daemon.
 */
export async function stopDaemon(): Promise<void> {
	closeDaemonConnection();
	daemonStatus = undefined;
	await runCommand("stop");
}

// ---------------------------------------------------------------------------
// Permission check
// ---------------------------------------------------------------------------

export interface PermissionStatus {
	accessibility: boolean;
	screenRecording: boolean;
}

/**
 * Check if Accessibility and Screen Recording permissions are granted.
 */
export async function checkPermissions(): Promise<PermissionStatus> {
	try {
		const { details } = await callTool("check_permissions", { prompt: false });
		return {
			accessibility: details.accessibility === true,
			screenRecording: (details.screen_recording ?? details.screenRecording) === true,
		};
	} catch {
		return { accessibility: false, screenRecording: false };
	}
}

/**
 * Validate the cua-driver setup: CLI available, daemon running, permissions granted.
 */
export async function validateSetup(ctx: ExtensionContext): Promise<{
	ready: boolean;
	cliAvailable: boolean;
	daemonRunning: boolean;
	permissions: PermissionStatus;
}> {
	let cliAvailable = false;
	try {
		await resolveCliPath();
		cliAvailable = true;
	} catch {
		// not installed
	}

	if (!cliAvailable) {
		return {
			ready: false,
			cliAvailable: false,
			daemonRunning: false,
			permissions: { accessibility: false, screenRecording: false },
		};
	}

	const daemonRunning = await ensureDaemonRunning(ctx);
	const permissions = await checkPermissions();

	return {
		ready: daemonRunning && permissions.accessibility && permissions.screenRecording,
		cliAvailable,
		daemonRunning,
		permissions,
	};
}
