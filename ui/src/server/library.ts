// The library folder: every direct subfolder holding a tsuzuki.json is a novel.
// The browser names a novel only by its folder name; this file turns that name
// into a path and refuses anything that could reach outside the library.

import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Workspace } from "../../../src/core/store.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { runtime } from "./runtime.ts";

const NOVEL_ID = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;

/** True when `text` can name a novel folder: one path segment, starting with a letter or digit. */
export function isNovelId(text: string): boolean {
	return NOVEL_ID.test(text);
}

const holdsConfig = (dir: string) =>
	statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true &&
	existsSync(join(dir, "tsuzuki.json"));

/**
 * The folder of novel `id` inside the library. Throws a plain sentence for a
 * name that is not a single safe segment or a folder without a tsuzuki.json.
 */
export function novelDir(id: string, root = runtime().libraryRoot): string {
	if (!isNovelId(id)) {
		throw new Error(
			`"${id}" is not a novel folder name. Use letters, digits, spaces, dots, dashes and underscores, starting with a letter or digit.`,
		);
	}
	const library = resolve(root);
	const dir = join(library, id);
	if (dirname(dir) !== library || !holdsConfig(dir)) {
		throw new Error(`There is no novel "${id}" in the library folder.`);
	}
	return dir;
}

/** The names of the library's novel folders, sorted. */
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
