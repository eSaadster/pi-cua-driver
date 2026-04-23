import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";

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
		throw new Error(
			"cua-driver not found on $PATH. Install it first:\n" +
			'/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"',
		);
	}
}

// ---------------------------------------------------------------------------
// Core exec
// ---------------------------------------------------------------------------

/**
 * Call a cua-driver tool via the CLI.
 *
 * cua-driver call <tool-name> '<json-args>' [--compact]
 *
 * Returns the parsed structuredContent (or full result in raw mode).
 */
export async function callTool(
	toolName: string,
	args: Record<string, unknown> | undefined,
	options?: { signal?: AbortSignal; timeout?: number; raw?: boolean },
): Promise<CuaResult> {
	const cli = await resolveCliPath();
	const cliArgs = ["call", toolName];

	if (args && Object.keys(args).length > 0) {
		cliArgs.push(JSON.stringify(args));
	}

	if (options?.raw) {
		cliArgs.push("--raw");
	}

	cliArgs.push("--compact");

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

	const parsed = JSON.parse(stdout.trim());

	// --raw mode: return the full MCP CallTool.Result
	if (options?.raw) {
		return {
			content: parsed.content ?? [],
			structuredContent: parsed.structuredContent,
			details: parsed.structuredContent ?? {},
			isError: parsed.isError ?? false,
		};
	}

	// Default: cua-driver call unwraps structuredContent
	// The CLI returns the structuredContent directly when not --raw
	if (typeof parsed === "object" && parsed !== null) {
		// Check if it looks like a CallTool.Result wrapper
		if (parsed.content && Array.isArray(parsed.content)) {
			return {
				content: parsed.content,
				structuredContent: parsed.structuredContent,
				details: parsed.structuredContent ?? {},
				isError: parsed.isError ?? false,
			};
		}
		// Otherwise it's the unwrapped structured content
		return {
			content: [{ type: "text" as const, text: JSON.stringify(parsed, null, 2) }],
			structuredContent: parsed,
			details: parsed,
			isError: false,
		};
	}

	return {
		content: [{ type: "text" as const, text: String(parsed) }],
		details: {},
		isError: false,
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
export async function getDaemonStatus(): Promise<DaemonStatus> {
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
		return { running: exitCode === 0 };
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

	// Give daemon time to start
	await new Promise((resolve) => setTimeout(resolve, 2000));

	const newStatus = await getDaemonStatus();
	return newStatus.running;
}

/**
 * Stop the cua-driver daemon.
 */
export async function stopDaemon(): Promise<void> {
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
	const { stdout, exitCode } = await runCommand("check_permissions");
	if (exitCode !== 0) {
		return { accessibility: false, screenRecording: false };
	}
	try {
		const parsed = JSON.parse(stdout.trim());
		return {
			accessibility: parsed.accessibility ?? false,
			screenRecording: parsed.screen_recording ?? parsed.screenRecording ?? false,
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
