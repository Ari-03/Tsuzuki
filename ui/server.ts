// Production entry of the web UI: Bun.serve on 127.0.0.1, static files from
// dist/client, everything else to the TanStack Start handler in dist/server.
// `tsuzuki ui` builds first and runs this file; tests import `serve`.

import { statSync } from "node:fs";
import { join, normalize } from "node:path";
import type { EngineProvider } from "../src/engines/engine.ts";
import { checkRequest } from "./src/server/guard.ts";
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
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port,
		idleTimeout: 0, // event streams stay open; they send their own heartbeat
		maxRequestBodySize: MAX_BODY_BYTES,
		fetch(request) {
			const refusal = checkRequest(request, port);
			if (refusal) return refusal;
			const file = clientFile(new URL(request.url).pathname);
			return file ? new Response(Bun.file(file)) : handler.fetch(request);
		},
	});
	const port = server.port ?? options.port;
	configureRuntime({ port });
	return {
		url: `http://127.0.0.1:${port}`,
		stop: () => server.stop(true),
	};
}

if (import.meta.main) {
	const port = Number(process.env.TSUZUKI_UI_PORT ?? 4777);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`TSUZUKI_UI_PORT must be a port number, not "${process.env.TSUZUKI_UI_PORT}".`);
	}
	await serve({ port, novels: process.env.TSUZUKI_NOVELS ?? process.cwd() });
}
