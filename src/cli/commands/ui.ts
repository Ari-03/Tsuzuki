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

// Resolves once `url` answers at all; throws when the server exits first or is too slow.
async function waitUntilUp(url: string, exited: Promise<number>): Promise<void> {
	const stopped = exited.then((code) => ({ code }));
	const deadline = Date.now() + STARTUP_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const answer = await Promise.race([
			fetch(url).then(
				() => true,
				() => false,
			),
			stopped,
		]);
		if (answer === true) return;
		if (answer !== false) {
			throw new Error(`The web UI server stopped while starting (exit code ${answer.code}).`);
		}
		await Bun.sleep(100);
	}
	throw new Error(`The web UI server did not answer at ${url}.`);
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
		const server = Bun.spawn([process.execPath, "run", join(UI_DIR, "server.ts")], {
			env: { ...process.env, TSUZUKI_NOVELS: library, TSUZUKI_UI_PORT: String(port) },
			stdio: ["ignore", "inherit", "inherit"],
		});
		// Ctrl-C reaches the server too (same process group); it decides when to exit.
		const ignore = () => {};
		const forward = () => server.kill("SIGTERM");
		process.on("SIGINT", ignore);
		process.on("SIGTERM", forward);
		try {
			const url = `http://127.0.0.1:${port}`;
			try {
				await waitUntilUp(url, server.exited);
			} catch (error) {
				server.kill();
				throw error;
			}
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
