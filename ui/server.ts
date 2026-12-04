// Production entry of the web UI: Bun.serve on 127.0.0.1, static files from
// dist/client, everything else to the TanStack Start handler in dist/server.
// `tsuzuki ui` builds first and runs this file, which reports its address
// over IPC once it listens (`ServerSignal`); tests import `serve`.

import { statSync } from "node:fs";
import { join, normalize } from "node:path";
import type { EngineProvider } from "../src/engines/engine.ts";
import { checkRequest, denyFraming } from "./src/server/guard.ts";
import { configureRuntime } from "./src/server/runtime.ts";

const DIST = join(import.meta.dir, "dist");
const CLIENT = join(DIST, "client");
const MAX_BODY_BYTES = 500 * 1024 * 1024;

type StartHandler = { fetch: (request: Request) => Response | Promise<Response> };

const isStartHandler = (value: unknown): value is StartHandler =>
	typeof value === "object" &&
	value !== null &&
	"fetch" in value &&
	typeof value.fetch === "function";

/** What `serve` needs: the port (0 picks a free one), the library folder, and optionally the engines. */
export type ServeOptions = { port: number; novels: string; engines?: () => EngineProvider };

/** A running server: its address and how to stop it. */
export type RunningServer = { url: string; stop(): Promise<void> };

// The built file under dist/client that `pathname` names, or null. Decoded,
// normalised and checked to stay inside dist/client.
function clientFile(pathname: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	const path = normalize(join(CLIENT, decoded));
	if (!path.startsWith(`${CLIENT}/`)) return null;
	return statSync(path, { throwIfNoEntry: false })?.isFile() ? path : null;
}

/**
 * Starts the UI server on 127.0.0.1. Configures the runtime before the app
 * loads, then again with the real port so the guard checks Host against it.
 * Throws when `ui/dist` is missing or stale.
 */
export async function serve(options: ServeOptions): Promise<RunningServer> {
	configureRuntime({
		libraryRoot: options.novels,
		port: options.port,
		...(options.engines && { engines: options.engines }),
	});
	// A computed path, so tsc does not look for types of the build output (DESIGN trap 7).
	const built: { default?: unknown } = await import(join(DIST, "server", "server.js"));
	const handler = built.default;
	if (!isStartHandler(handler)) {
		throw new Error("The web UI is not built. Run `bun run build:ui` first.");
	}
	// A built file when the path names one, else the app.
	const answer = (request: Request) => {
		const file = clientFile(new URL(request.url).pathname);
		return file ? new Response(Bun.file(file)) : handler.fetch(request);
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port,
		idleTimeout: 0, // event streams stay open; they send their own heartbeat
		maxRequestBodySize: MAX_BODY_BYTES,
		async fetch(request): Promise<Response> {
			const response = checkRequest(request, port) ?? (await answer(request));
			denyFraming(response.headers);
			return response;
		},
	});
	const port = server.port ?? options.port;
	configureRuntime({ port });
	return {
		url: `http://127.0.0.1:${port}`,
		stop: () => server.stop(true),
	};
}

/**
 * What this file tells `tsuzuki ui` over IPC once it has tried to listen:
 * the address it bound, or that the port is taken. The launcher trusts no
 * other sign that the server is up (src/cli/commands/ui.ts checks this shape).
 */
export type ServerSignal = { type: "ready"; url: string } | { type: "port-in-use"; port: number };

const portInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

if (import.meta.main) {
	const port = Number(process.env.TSUZUKI_UI_PORT ?? 4777);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`TSUZUKI_UI_PORT must be a port number, not "${process.env.TSUZUKI_UI_PORT}".`);
	}
	const tell = (signal: ServerSignal) => process.send?.(signal);
	try {
		const { url } = await serve({ port, novels: process.env.TSUZUKI_NOVELS ?? process.cwd() });
		tell({ type: "ready", url });
	} catch (error) {
		if (!portInUse(error)) throw error;
		if (!process.send) {
			throw new Error(`Port ${port} is already in use. Set TSUZUKI_UI_PORT to another port.`);
		}
		tell({ type: "port-in-use", port });
		process.exitCode = 1;
		process.disconnect?.();
	}
}
