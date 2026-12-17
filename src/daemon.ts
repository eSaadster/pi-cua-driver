import { Socket } from "node:net";

// The daemon speaks newline-delimited JSON without request IDs. Keep one warm
// connection, but give concurrent callers separate sockets so replies cannot cross.
let idle: Socket | undefined;
let idlePath: string | undefined;

export function closeDaemonConnection(): void {
	idle?.destroy();
	idle = undefined;
}

export async function callDaemon(
	path: string,
	name: string,
	args: Record<string, unknown> = {},
	{ signal, timeout = 30_000 }: { signal?: AbortSignal; timeout?: number } = {},
): Promise<unknown> {
	signal?.throwIfAborted();
	const request = JSON.stringify({ method: "call", name, args }) + "\n";
	const cached = idlePath === path && idle && !idle.destroyed && !idle.readableEnded ? idle : undefined;
	const socket = cached?.ref() ?? new Socket();
	if (cached) idle = undefined;

	return new Promise((resolve, reject) => {
		let sent = false;
		let size = 0;
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => fail(new Error(`cua-driver ${name} timed out`)), timeout);
		const abort = () => fail(signal?.reason);
		const closed = () => fail(new Error(`cua-driver closed the connection during ${name}`));

		function cleanup() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			socket.off("connect", send).off("data", receive).off("close", closed).off("error", fail);
		}

		function fail(error: unknown) {
			cleanup();
			socket.destroy();
			// A lost reply can mean that a click already happened. Only fall back
			// to the CLI if we know the daemon never received the request.
			if (!sent && !signal?.aborted) resolve(undefined);
			else reject(error);
		}

		function send() {
			sent = true;
			socket.write(request);
		}

		function receive(chunk: Buffer) {
			size += chunk.length;
			if (size > 50 * 1024 * 1024) return fail(new Error("cua-driver response exceeds 50 MB"));
			chunks.push(chunk);
			if (!chunk.includes(10)) return;
			try {
				const reply = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
				if (reply.ok !== true || !reply.result) throw new Error(reply.error ?? "Invalid cua-driver reply");
				cleanup();
				closeDaemonConnection();
				idlePath = path;
				idle = socket.unref();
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
		else socket.connect({ path }, send);
	});
}
