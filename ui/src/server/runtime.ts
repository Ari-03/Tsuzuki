// The UI server's per-process settings: library folder, port, engines.
// Kept on globalThis because dev reloads re-run this module (DESIGN trap 5) and
// browser tests set it from the source copy while the bundle reads its own.
// In production only the bundle's copy runs: ui/server.ts calls the bundle's
// `configureRuntime`, so the default engines are the bundle's (round 6).

import { resolve } from "node:path";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { createEngine } from "../../../src/engines/factory.ts";

/** What every server-side part of the UI reads about the running process. */
export type Runtime = {
	/** Absolute path of the folder whose subfolders are the novels. */
	libraryRoot: string;
	/** The port the server really listens on; the guard checks Host against it. */
	port: number;
	/** Called per run start, so an `ant auth login` done while the server is up is picked up. */
	engines: () => EngineProvider;
	/** True under TSUZUKI_ENGINE=fake; every page then shows the fake-engine banner. */
	fake: boolean;
	/** Random per server start; a new one after an SSE reconnect means the server restarted. */
	serverId: string;
};

/** The parts of the runtime `configureRuntime` may set. */
export type RuntimeOptions = Partial<Omit<Runtime, "serverId">>;

declare global {
	var tsuzukiUiRuntime: Runtime | undefined;
}

function defaults(env: NodeJS.ProcessEnv = process.env): Runtime {
	return {
		libraryRoot: resolve(env.TSUZUKI_NOVELS ?? process.cwd()),
		port: Number(env.TSUZUKI_UI_PORT ?? 4777),
		engines: () => (id) => createEngine(id),
		fake: env.TSUZUKI_ENGINE === "fake",
		serverId: crypto.randomUUID(),
	};
}

/** The one runtime of this process, built from the environment on first use. */
export function runtime(): Runtime {
	globalThis.tsuzukiUiRuntime ??= defaults();
	return globalThis.tsuzukiUiRuntime;
}

/**
 * Overrides parts of the runtime. `server.ts` calls the bundle's copy before the
 * first request and again with the real port once listening; tests call it to
 * point at a temp library or swap the engines.
 */
export function configureRuntime(options: RuntimeOptions): Runtime {
	const next: Runtime = { ...runtime(), ...options };
	if (options.libraryRoot !== undefined) next.libraryRoot = resolve(options.libraryRoot);
	globalThis.tsuzukiUiRuntime = next;
	return next;
}
