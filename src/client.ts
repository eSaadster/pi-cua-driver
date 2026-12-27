import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { callDaemon, closeDaemonConnection } from "./daemon.js";
import { timed } from "./metrics.js";
import { isModernVersion, modernizeCall } from "./protocol.js";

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
	const flags = await cliInfo(cli);
	const effective = flags.modern ? modernizeCall(toolName, args ?? {}) : { name: toolName, args: args ?? {} };
	if (!flags.modern && toolName === "get_window_state" && effective.args.capture_mode === "ax" && !effective.args.screenshot_out_file &&
		effective.args.include_screenshot === undefined && flags.screenshotConfig) {
		effective.args = { ...effective.args, include_screenshot: false };
	}
	// Without an explicit object, some CLI versions wait for JSON on stdin.
	const cliArgs = ["call", effective.name, JSON.stringify(effective.args)];
	if (options?.raw && flags.raw) cliArgs.push("--raw");
	if (flags.compact) cliArgs.push("--compact");
	if (process.env.CUADRIVER_SOCKET) cliArgs.push("--socket", process.env.CUADRIVER_SOCKET);

	let stdout: string;
	let stderr: string;
	try {
		({ stdout, stderr } = await execFileAsync(cli, cliArgs, {
			signal: options?.signal,
			timeout: options?.timeout ?? 30_000,
			maxBuffer: 50 * 1024 * 1024, // 50 MB — large screenshots
			env: { ...process.env },
		}));
	} catch (error: unknown) {
		options?.signal?.throwIfAborted();
		// Modern CLIs exit 1 on a tool refusal and print the structured result
		// on stdout. That is an answer from the driver, not a lost command.
		const text = (error as { stdout?: unknown })?.stdout;
		if (typeof text === "string" && text.trim()) {
			try {
				const result = normalizeResult(JSON.parse(text.trim()), options?.raw, flags.modern);
				return { ...result, isError: true };
			} catch {
				// Not JSON: a launch, timeout or interrupted process error.
			}
		}
		throw error;
	}

	if (stderr && stderr.includes("error")) {
		// cua-driver exits non-zero on tool errors, but log stderr just in case
		console.error(`cua-driver ${toolName} stderr: ${stderr}`);
	}

	return normalizeResult(JSON.parse(stdout.trim()), options?.raw, flags.modern);
}

interface CliInfo {
	raw: boolean;
	compact: boolean;
	modern: boolean;
	screenshotConfig: boolean;
}

let probe: Promise<CliInfo> | undefined;

function cliInfo(cli: string): Promise<CliInfo> {
	probe ??= execFileAsync(cli, ["call", "--help"], { timeout: 5_000 })
		.then(async ({ stdout, stderr }) => {
			const raw = /--raw\b/.test(stdout + stderr);
			const compact = /--compact\b/.test(stdout + stderr);
			let config: Record<string, unknown> | undefined;
			try {
				const args = ["call", "get_config", "{}"];
				if (compact) args.push("--compact");
				if (process.env.CUADRIVER_SOCKET) args.push("--socket", process.env.CUADRIVER_SOCKET);
				const got = await execFileAsync(cli, args, { timeout: 10_000 });
				const parsed = JSON.parse(got.stdout.trim());
				config = parsed?.structuredContent ?? parsed;
			} catch {
				// Older fixtures and CLIs without a live daemon keep the legacy path.
			}
			return {
				raw, compact, modern: isModernVersion(config?.version),
				screenshotConfig: typeof config?.get_window_state === "object" && config?.get_window_state !== null,
			};
		})
		.catch(() => ({ raw: false, compact: false, modern: false, screenshotConfig: false }));
	return probe;
}

export function resetCliProbes(): void {
	probe = undefined;
}

// The socket returns MCP CallTool.Result. The CLI usually unwraps structuredContent.
function normalizeResult(parsed: unknown, raw = false, modernCli = false): CuaResult {
	if (typeof parsed !== "object" || parsed === null) {
		return { content: [{ type: "text", text: String(parsed) }], details: {}, isError: false };
	}
	// A modern CLI fallback returns structured JSON with an inline base64 PNG
	// instead of MCP content blocks. Surface it as the image block Pi expects.
	if (modernCli && raw && typeof (parsed as Record<string, unknown>).screenshot_png_b64 === "string") {
		const { screenshot_png_b64: data, ...rest } = parsed as Record<string, unknown> & { screenshot_png_b64: string };
		return {
			content: [
				{ type: "image", data, mimeType: typeof rest.screenshot_mime_type === "string" ? rest.screenshot_mime_type : "image/png" },
				{ type: "text", text: JSON.stringify(rest) },
			],
			structuredContent: rest, details: rest, isError: false,
		};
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
		const fullArgs = [subcommand, ...args];
		if (process.env.CUADRIVER_SOCKET) fullArgs.push("--socket", process.env.CUADRIVER_SOCKET);
		const result = await execFileAsync(cli, fullArgs, {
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
	// After an update, 0.86 briefly answers permissions_pending while its
	// permission gate warms up. Give that startup window a moment before
	// reporting missing grants.
	for (let waited = 0; waited <= 3_000; waited += 200) {
		try {
			const { details, isError, content } = await callTool("check_permissions", { prompt: false });
			const text = content.map((part) => part.type === "text" ? part.text : "").join(" ");
			if (isError && /permissions_pending|waiting for permissions/i.test(text)) {
				await new Promise((resolve) => setTimeout(resolve, 200));
				continue;
			}
			return {
				accessibility: details.accessibility === true,
				screenRecording: (details.screen_recording ?? details.screenRecording) === true,
			};
		} catch (error) {
			if (!/permissions_pending|waiting for permissions/i.test(error instanceof Error ? error.message : String(error))) break;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}
	return { accessibility: false, screenRecording: false };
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
