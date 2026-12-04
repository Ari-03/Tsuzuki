// `tsuzuki ui`: build the web UI, start its server on 127.0.0.1 and open the
// browser (docs/ui/DESIGN.md section 3). The server is a child process so it
// gets a fresh build of everything in src/ and ui/src.

import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Command, intFlag, parseFlags, print, UsageError, warn } from "../context.ts";

const UI_DIR = resolve(import.meta.dir, "../../../ui");
const DEFAULT_PORT = 4777;
const STARTUP_TIMEOUT_MS = 15_000;

const isNovelFolder = (dir: string) => existsSync(join(dir, "tsuzuki.json"));

/** The library folder the server lists, and the novel to open first when there is one. */
export type LibraryChoice = { library: string; novel: string | null };

/**
 * Picks the library folder: `--novels`; else the parent of `-C`; else the current
 * folder when it is not a novel; else its parent. When the chosen novel folder
 * (`-C`, or the current folder) is a novel, it is the one to open.
 */
export function resolveLibrary(
	values: { novels?: string; dir?: string },
	cwd: string,
): LibraryChoice {
	if (values.novels !== undefined) return { library: resolve(cwd, values.novels), novel: null };
	const folder = resolve(cwd, values.dir ?? ".");
	if (values.dir === undefined && !isNovelFolder(folder)) return { library: folder, novel: null };
	return {
		library: dirname(folder),
		novel: isNovelFolder(folder) ? basename(folder) : null,
	};
}

// Runs `bun --bun vite build` in ui/, showing its output only when it fails.
async function buildUi(): Promise<void> {
	const build = Bun.spawn([process.execPath, "--bun", "vite", "build"], {
		cwd: UI_DIR,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(build.stdout).text(),
		new Response(build.stderr).text(),
		build.exited,
	]);
	if (code !== 0) {
		throw new Error(`Building the web UI failed:\n${out}${err}`.trimEnd());
	}
}

// What the server child said over IPC (ui/server.ts, `ServerSignal`).
type Signal = { type: "ready"; url: string } | { type: "port-in-use" };

// The server's message as a `Signal`, or null for anything else.
function readSignal(message: unknown): Signal | null {
	if (typeof message !== "object" || message === null || !("type" in message)) return null;
	if (message.type === "port-in-use") return { type: "port-in-use" };
	if (message.type === "ready" && "url" in message && typeof message.url === "string") {
		return { type: "ready", url: message.url };
	}
	return null;
}

/**
 * Starts ui/server.ts on `port` (0 picks a free one) and resolves with its
 * address, which the server sends only after its own listen succeeded, so a
 * different server already on the port is never mistaken for it. Kills the
 * child and throws a plain sentence when the port is taken, the server stops
 * first, or it does not report in time.
 */
export async function startServer(library: string, port: number) {
	const signal = Promise.withResolvers<Signal>();
	const server = Bun.spawn([process.execPath, "run", join(UI_DIR, "server.ts")], {
		env: { ...process.env, TSUZUKI_NOVELS: library, TSUZUKI_UI_PORT: String(port) },
		stdio: ["ignore", "inherit", "inherit"],
		ipc(message) {
			const read = readSignal(message);
			if (read) signal.resolve(read);
		},
	});
	// A last IPC message can land just after the exit is seen, so an exit waits briefly for it.
	const exited = server.exited.then(async (code) => {
		const late = await Promise.race([signal.promise, Bun.sleep(200).then(() => null)]);
		return late ?? { type: "exited" as const, code };
	});
	const slow = Bun.sleep(STARTUP_TIMEOUT_MS).then(() => ({ type: "slow" as const }));
	const first = await Promise.race([signal.promise, exited, slow]);
	if (first.type === "ready") return { url: first.url, server };
	server.kill();
	switch (first.type) {
		case "port-in-use":
			throw new Error(
				`Port ${port} is already in use, maybe by another Tsuzuki. Choose another with --port.`,
			);
		case "slow":
			throw new Error(`The web UI server did not start within ${STARTUP_TIMEOUT_MS / 1000} s.`);
		case "exited":
			throw new Error(`The web UI server stopped while starting (exit code ${first.code}).`);
	}
}

// Opens `page` in the default browser with macOS `open`; false when that failed.
async function openBrowser(page: string): Promise<boolean> {
	try {
		return (
			(await Bun.spawn(["open", page], { stdio: ["ignore", "ignore", "ignore"] }).exited) === 0
		);
	} catch {
		return false;
	}
}

/** Starts the local web UI and waits until it ends. */
export const uiCommand: Command = {
	name: "ui",
	summary: "Open the web control panel in the browser",
	usage: `Usage: tsuzuki ui [--novels <dir>] [-C <novel folder>] [--port <n>] [--no-open]

Builds the web UI and serves it on http://127.0.0.1:<port> until Ctrl-C.
Ctrl-C once lets chapters in flight finish; twice stops at once.

  --novels <dir>      Folder whose subfolders are novels (default: the current folder,
                      or its parent when the current folder is a novel)
  -C, --dir <folder>  A novel folder: its parent is the library, and it opens first
  --port <n>          Port to listen on (default: ${DEFAULT_PORT})
  --no-open           Do not open the browser`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			novels: { type: "string" },
			port: { type: "string" },
			open: { type: "boolean" },
		});
		const port = intFlag(values.port, "port") ?? DEFAULT_PORT;
		if (port > 65535) throw new UsageError(`--port must be at most 65535, not ${port}.`);
		const { library, novel } = resolveLibrary(values, process.cwd());
		if (!existsSync(library)) throw new Error(`The library folder ${library} does not exist.`);

		await buildUi();
		const { url, server } = await startServer(library, port);
		// Ctrl-C reaches the server too (same process group); it decides when to exit.
		const ignore = () => {};
		const forward = () => server.kill("SIGTERM");
		process.on("SIGINT", ignore);
		process.on("SIGTERM", forward);
		try {
			print(cli, `Tsuzuki is running at ${url} (Ctrl-C to quit)`);
			if (values.open !== false) {
				const page = novel === null ? url : `${url}/n/${encodeURIComponent(novel)}`;
				if (!(await openBrowser(page)))
					warn(cli, `Could not open the browser. Open ${page} yourself.`);
			}
			return await server.exited;
		} finally {
			process.off("SIGINT", ignore);
			process.off("SIGTERM", forward);
		}
	},
};
