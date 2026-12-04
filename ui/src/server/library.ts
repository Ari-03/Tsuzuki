// The library folder: every direct subfolder holding a tsuzuki.json is a novel.
// The browser names a novel only by its folder name; this file turns that name
// into a path and refuses anything that could reach outside the library,
// including through a symbolic link (DESIGN section 7, point 6).

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { evalStampPath, type SavedEvalRun, savedEvalRun } from "../../../src/app/index.ts";
import type { Workspace } from "../../../src/core/store.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { runtime } from "./runtime.ts";

const NOVEL_ID = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;

/** True when `text` can name a novel folder: one path segment, starting with a letter or digit. */
export function isNovelId(text: string): boolean {
	return NOVEL_ID.test(text);
}

// What is at `path` itself, without following a link; undefined when nothing is.
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

// A real folder (not a link to one) holding a real tsuzuki.json.
const holdsConfig = (dir: string) =>
	entry(dir)?.isDirectory() === true && entry(join(dir, "tsuzuki.json"))?.isFile() === true;

// What Tsuzuki keeps in a novel folder. A link at any of these could send a
// run's or the server's reads and writes outside the library, so none may be one.
const MANAGED = [
	"tsuzuki.json",
	"tsuzuki.db",
	"tsuzuki.db-wal",
	"tsuzuki.db-shm",
	"tsuzuki.lock",
	"imports",
	join("imports", "raw"),
	join("imports", "human"),
	"learned",
	"out",
	join("out", "chapters"),
	"eval",
];

/**
 * True when `path` stays inside `folder` once links are followed: the path
 * itself when something is there, else the nearest existing folder above it,
 * which is where a write would land. Call it before reading a file in a novel
 * folder, or writing one the server did not just create.
 */
export function staysInside(folder: string, path: string): boolean {
	let probe = resolve(path);
	while (entry(probe) === undefined) {
		const up = dirname(probe);
		if (up === probe) return false;
		probe = up;
	}
	try {
		const real = realpathSync(probe);
		const base = realpathSync(folder);
		return real === base || real.startsWith(`${base}${sep}`);
	} catch {
		return false; // a link to nothing
	}
}

/**
 * The folder of novel `id` inside the library. Throws a plain sentence for a
 * name that is not a single safe segment, a folder without a tsuzuki.json, a
 * link to a folder, or a novel with a link where Tsuzuki keeps its files.
 */
export function novelDir(id: string, root = runtime().libraryRoot): string {
	if (!isNovelId(id)) {
		throw new Error(
			`"${id}" is not a novel folder name. Use letters, digits, spaces, dots, dashes and underscores, starting with a letter or digit.`,
		);
	}
	const library = resolve(root);
	const dir = join(library, id);
	if (dirname(dir) !== library || !holdsConfig(dir) || !staysInside(library, dir)) {
		throw new Error(`There is no novel "${id}" in the library folder.`);
	}
	const link = MANAGED.find((name) => entry(join(dir, name))?.isSymbolicLink());
	if (link !== undefined) {
		throw new Error(
			`The novel folder "${id}" has a link at ${link}. Tsuzuki works only with real folders and files inside the library; replace the link with the folder or file itself.`,
		);
	}
	return dir;
}

/** The names of the library's novel folders, sorted. A link to a folder is not listed. */
export function novelIds(root = runtime().libraryRoot): string[] {
	const library = resolve(root);
	const names = readdirSync(library).filter(
		(name) => isNovelId(name) && holdsConfig(join(library, name)),
	);
	return names.sort((a, b) => a.localeCompare(b));
}

/**
 * Opens novel `id` without its lock (reads work while a run or a CLI command
 * holds it), runs `read` and always closes it. Every read server function uses it.
 */
export function readNovel<T>(id: string, read: (workspace: Workspace) => T): T {
	const workspace = openWorkspace(novelDir(id));
	try {
		return read(workspace);
	} finally {
		workspace.close();
	}
}

/**
 * Eval run `runId`'s stamp (eval-stamp.ts), or null when it is missing,
 * unreadable, or a link that leads out of the novel folder. Every read of a
 * stamp in the server goes through here.
 */
export function evalStamp(workspace: Workspace, runId: number): SavedEvalRun | null {
	const { root, evalDir } = workspace.paths;
	return staysInside(root, evalStampPath(evalDir, runId)) ? savedEvalRun(evalDir, runId) : null;
}
