// The library folder: every direct subfolder holding a tsuzuki.json is a novel.
// The browser names a novel only by its folder name; this file turns that name
// into a path and refuses anything that could reach outside the library,
// including through a symbolic link (DESIGN section 7, point 6).

import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { staysInside } from "../../../src/core/fs.ts";
import type { Workspace } from "../../../src/core/store.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { noNovelText } from "../shared/words.ts";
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

// The folder `id` names, when it is a novel: a real folder, directly in the library, with a tsuzuki.json.
function novelFolder(id: string, root: string): string | null {
	const library = resolve(root);
	const dir = join(library, id);
	return dirname(dir) === library && holdsConfig(dir) && staysInside(library, dir) ? dir : null;
}

/** True when `id` names a novel in the library; the novel layout answers 404 otherwise. */
export const isNovel = (id: string, root = runtime().libraryRoot) =>
	isNovelId(id) && novelFolder(id, root) !== null;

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
	const dir = novelFolder(id, root);
	if (dir === null) throw new Error(noNovelText(id));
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
 * `workspace` with its learned bundle read now, which every later
 * `loadLearned` hands back. `readLearned` checks the bundle's stamp in the
 * database before and after reading the files. Inside `store.snapshot` both
 * checks see the frozen stamp while the files are live, so a learn save in
 * progress would pass as current (U55). Call this outside any snapshot, then
 * read the rest inside one. A read that throws (a link out, broken JSON)
 * throws again from `loadLearned`, so only a view that uses the bundle fails.
 * `paths` and `config` are copied as they are now; a view never changes them.
 */
export function withLearnedRead(workspace: Workspace): Workspace {
	let load: Workspace["loadLearned"];
	try {
		const bundle = workspace.loadLearned();
		load = () => bundle;
	} catch (error) {
		load = () => {
			throw error;
		};
	}
	return { ...workspace, loadLearned: load };
}

/**
 * Opens novel `id` without its lock (reads work while a run or a CLI command
 * holds it), reads its learned bundle (`withLearnedRead`), runs `read` inside
 * one `store.snapshot`, so the whole reply comes from one state of the
 * database, and always closes it. Every read server function uses it; `read`
 * is synchronous, as a snapshot must be.
 */
export function readNovel<T>(id: string, read: (workspace: Workspace) => T): T {
	const workspace = openWorkspace(novelDir(id));
	try {
		const learned = withLearnedRead(workspace);
		return learned.store.snapshot(() => read(learned));
	} finally {
		workspace.close();
	}
}
