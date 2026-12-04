// File helpers shared by every module that reads or writes a novel folder.
// Contract file: only the architect changes it.

import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";

/**
 * Writes a file so readers see either the old content or the new, never a
 * partial file: write to a sibling temp file, then rename over the target.
 * The temp name is random, so concurrent writes of one path (in one process
 * or several) never share a temp file; the last rename wins.
 */
export async function writeFileAtomic(path: string, content: string | Uint8Array): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	await writeFile(temp, content);
	await rename(temp, path);
}

// True when the real path `real` is the real folder `base` or lies under it.
const within = (base: string, real: string) => real === base || real.startsWith(`${base}${sep}`);

/**
 * True when `path` stays inside `folder` once links are followed: the path
 * itself when something is there, else the nearest existing folder above it,
 * which is where a write would land. Call it before writing a file in a novel
 * folder the caller did not just create; reads go through `readInside`.
 */
export function staysInside(folder: string, path: string): boolean {
	let probe = resolve(path);
	while (lstatSync(probe, { throwIfNoEntry: false }) === undefined) {
		const up = dirname(probe);
		if (up === probe) return false;
		probe = up;
	}
	try {
		return within(realpathSync(folder), realpathSync(probe));
	} catch {
		return false; // a link to nothing
	}
}

/**
 * The bytes of the file at `path`, read only when its real path (links
 * followed) stays inside the real `folder`. The resolved path is what is
 * read, so swapping the link at `path` after the check does not redirect the
 * read; a folder on the resolved path swapped for a link in between could
 * (known limit, ADR 0002). Null when
 * nothing is there (a dangling link included) or it is not a file. Throws a
 * plain sentence, which never holds the file's text, for a path that leads out.
 */
export function readInside(folder: string, path: string): Buffer | null {
	let real: string;
	try {
		real = realpathSync(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	if (!within(realpathSync(folder), real)) {
		throw new Error(
			`${relative(folder, resolve(path))} is a link that leads out of the novel folder. Tsuzuki reads only files inside it; replace the link with the file itself.`,
		);
	}
	return statSync(real).isFile() ? readFileSync(real) : null;
}
