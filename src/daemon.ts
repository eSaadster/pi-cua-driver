import { Socket } from "node:net";
import { DEFAULT_SESSION, isModernVersion, modernizeCall } from "./protocol.js";

// The compatibility stream has no request IDs. Lease each socket exclusively
// through its reply; retain a small warm set for parallel reads and captures.
// Starting with 0.86, window tokens belong to the connection's session and
// another read of the window replaces them. Modern drivers therefore keep one
// connection and serialize requests; older drivers keep the parallel pool.
const idle: Socket[] = [];
const maxIdle = 4;
let idlePath: string | undefined;
let generation = 0;
const supportsIncludeScreenshot = new WeakSet<Socket>();
let modeKind: "modern" | "legacy" | undefined;
let modePath: string | undefined;
let detecting: Promise<void> | undefined;
let detectRelease: (() => void) | undefined;
let modernTail: Promise<void> = Promise.resolve();

export function closeDaemonConnection(): void {
	generation++;
	for (const socket of idle.splice(0)) socket.destroy();
	modeKind = undefined;
	modePath = undefined;
}

function resetForPath(path: string): void {
	if (idlePath === undefined || idlePath === path) return;
	closeDaemonConnection();
	idlePath = undefined;
}

function acquire(path: string): Socket | undefined {
	if (idlePath !== path) {
		for (const socket of idle.splice(0)) socket.destroy();
		idlePath = path;
	}
	while (idle.length) {
		const socket = idle.pop()!;
		if (!socket.destroyed && !socket.readableEnded && socket.writable) return socket.ref();
		socket.destroy();
	}
}

export async function callDaemon(
	path: string,
	name: string,
	args: Record<string, unknown> = {},
	{ signal, timeout = 30_000 }: { signal?: AbortSignal; timeout?: number } = {},
): Promise<unknown> {
	signal?.throwIfAborted();
	resetForPath(path);
	if (modeKind === "modern" && modePath === path) {
		const run = modernTail.then(() => {
			signal?.throwIfAborted();
			return request(path, name, args, { signal, timeout });
		});
		modernTail = run.then(() => undefined, () => undefined);
		return run;
	}
	if (modeKind === "legacy" && modePath === path) return request(path, name, args, { signal, timeout });
	// The first request decides which contract this daemon speaks. Hold the
	// other callers until that one connection has negotiated the mode.
	if (detecting) {
		await detecting;
		signal?.throwIfAborted();
		return callDaemon(path, name, args, { signal, timeout });
	}
	let release!: () => void;
	detecting = new Promise<void>((resolve) => { release = resolve; });
	const gate = release;
	detectRelease = gate;
	try {
		return await request(path, name, args, { signal, timeout });
	} finally {
		if (detectRelease === gate) {
			detectRelease = undefined;
			detecting = undefined;
			gate();
		}
	}
}

function releaseLegacyGate(): void {
	if (!detectRelease) return;
	const release = detectRelease;
	detectRelease = undefined;
	detecting = undefined;
	release();
}

function request(
	path: string,
	name: string,
	input: Record<string, unknown>,
	{ signal, timeout = 30_000 }: { signal?: AbortSignal; timeout?: number },
): Promise<unknown> {
	signal?.throwIfAborted();
	const modern = () => modeKind === "modern" && modePath === path;
	const axOnly = name === "get_window_state" && input.capture_mode === "ax" &&
		!input.screenshot_out_file && input.include_screenshot === undefined;
	// Capture inputs before asynchronous setup. A modern call is translated only
	// after get_config says which contract the daemon implements.
	const args = axOnly ? { ...input } : input;
	const cached = acquire(path);
	const lease = generation;
	const socket = cached ?? new Socket();
	const modernConnection = modern();

	return new Promise((resolve, reject) => {
		let sent = false;
		let setup: "cursor" | "cursor_fallback" | "cursor_new" | "config" | "delays" | undefined;
		let size = 0;
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => fail(new Error(`cua-driver ${name} timed out`)), timeout);
		const abort = () => fail(signal?.reason);
		const closed = () => fail(new Error(`cua-driver closed the connection during ${name}`));

		function cleanup() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			socket.off("connect", configure).off("data", receive).off("close", closed).off("error", fail);
		}

		function fail(error: unknown) {
			cleanup();
			socket.destroy();
			// A lost reply can mean that a click already happened. Only fall back
			// to the CLI if we know the daemon never received the request.
			if (!sent && !signal?.aborted) resolve(undefined);
			else reject(error);
		}

		function write(method: string, tool: string, toolArgs: Record<string, unknown>) {
			socket.write(JSON.stringify({ method, name: tool, args: toolArgs }) + "\n");
		}

		// Setup runs on this connection, before the caller's request. An older
		// daemon can reject an optional setting without blocking the actual tool.
		function configure() {
			setup = "cursor";
			write("call", "set_agent_cursor_enabled", { enabled: false, cursor_id: "default" });
		}

		const failureText = (reply: { error?: unknown; result?: { content?: Array<{ text?: unknown }> } }) =>
			`${typeof reply.error === "string" ? reply.error : ""} ${(reply.result?.content ?? []).map((part) => typeof part.text === "string" ? part.text : "").join(" ")}`;

		function advanceSetup(reply: { ok: boolean; error?: unknown; result?: { isError?: boolean; content?: Array<{ text?: unknown }>; structuredContent?: Record<string, unknown> } }) {
			const failed = reply.ok !== true || reply.result?.isError === true;
			const why = failureText(reply);
			if (setup === "cursor") {
				if (!failed) {
					setup = "config";
					write("call", "get_config", {});
					return;
				}
				if (/unknown tool:?\s*set_agent_cursor_enabled/i.test(why)) {
					setup = "cursor_new";
					write("call", "set_agent_cursor", { enabled: false, session: DEFAULT_SESSION });
					return;
				}
				// Drivers that scope the default cursor to the socket session reject
				// the legacy cursor_id. Retry that optional toggle only once.
				setup = "cursor_fallback";
				write("call", "set_agent_cursor_enabled", { enabled: false });
				return;
			}
			if (setup === "cursor_fallback") {
				if (failed && /unknown tool:?\s*set_agent_cursor_enabled/i.test(why)) {
					setup = "cursor_new";
					write("call", "set_agent_cursor", { enabled: false, session: DEFAULT_SESSION });
					return;
				}
				setup = "config";
				write("call", "get_config", {});
				return;
			}
			if (setup === "cursor_new") {
				setup = "config";
				write("call", "get_config", {});
				return;
			}
			if (setup === "config" && reply.ok && reply.result?.isError !== true) {
				const config = reply.result?.structuredContent ?? {};
				const isModern = isModernVersion(config.version);
				if (isModern) {
					modeKind = "modern";
					modePath = path;
				} else if (!modernConnection) {
					modeKind = "legacy";
					modePath = path;
					// Legacy drivers keep the parallel pool: other callers may open
					// their own connections as soon as the contract is known.
					releaseLegacyGate();
				}
				if (typeof config.get_window_state === "object" && config.get_window_state !== null) {
					supportsIncludeScreenshot.add(socket);
				}
				const overrides: Record<string, number> = {};
				for (const key of ["action_delay", "post_action_delay", "action_delay_ms", "post_action_delay_ms"]) {
					if (typeof config[key] === "number" && config[key] > 0) overrides[key] = 0;
				}
				if (Object.keys(overrides).length) {
					setup = "delays";
					write("call", "set_config", overrides);
					return;
				}
			}
			send();
		}

		function send() {
			setup = undefined;
			let request: string;
			if (modern()) {
				const mapped = modernizeCall(name, args);
				const wire: Record<string, unknown> = { ...mapped.args };
				if (wire.session === undefined) wire.session = DEFAULT_SESSION;
				request = JSON.stringify({ method: "call", name: mapped.name, args: wire }) + "\n";
			} else {
				// Older drivers ignore capture_mode for screenshot capture. Learn the
				// explicit flag from the setup reply, even on the first call.
				if (axOnly && supportsIncludeScreenshot.has(socket)) args.include_screenshot = false;
				request = JSON.stringify({ method: "call", name, args }) + "\n";
			}
			sent = true;
			try {
				socket.write(request);
			} catch (error) {
				fail(error);
			}
		}

		function keep(socket: Socket, isModern: boolean): void {
			if (lease !== generation) {
				socket.destroy();
				return;
			}
			if (isModern) idle.splice(0).forEach((other) => other !== socket && other.destroy());
			if (idle.length < maxIdle) idle.push(socket.unref());
			else socket.destroy();
		}

		function receive(chunk: Buffer) {
			size += chunk.length;
			if (size > 50 * 1024 * 1024) return fail(new Error("cua-driver response exceeds 50 MB"));
			chunks.push(chunk);
			if (!chunk.includes(10)) return;
			try {
				const data = chunks.length === 1 ? chunk : Buffer.concat(chunks, size);
				const reply = JSON.parse(data.toString("utf8"));
				if (setup) {
					chunks.length = 0;
					size = 0;
					return advanceSetup(reply);
				}
				if (reply.ok !== true || !reply.result) {
					if (modern()) {
						// A daemon-level refusal (an unknown tool, for example) is a tool
						// result the model can read, not a lost connection.
						cleanup();
						keep(socket, true);
						const error = String(reply.error ?? "Invalid cua-driver reply");
						resolve({ content: [{ type: "text", text: error }], structuredContent: { error, status: "refused" }, isError: true });
						return;
					}
					throw new Error(reply.error ?? "Invalid cua-driver reply");
				}
				cleanup();
				keep(socket, modern());
				resolve(reply.result);
			} catch (error) {
				fail(error);
			}
		}

		// Keep an error listener while idle in case the daemon restarts.
		if (!cached) socket.on("error", socket.destroy.bind(socket, undefined));
		socket.on("error", fail).on("close", closed).on("data", receive);
		signal?.addEventListener("abort", abort, { once: true });
		if (cached) send();
		else socket.connect({ path }, configure);
	});
}
