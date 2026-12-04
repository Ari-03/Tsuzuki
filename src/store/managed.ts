// The files Tsuzuki writes in a novel folder, and the one way it deletes them
// (ADR 0002). A writer records each path, and the staging name it renames
// from, in `managed_files` before writing. Cleanup deletes only recorded
// paths, one regular file at a time: never a file the owner put there, never
// through a link, never a folder.

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { staysInside } from "../core/fs.ts";
import type { ManagedFile, Workspace } from "../core/store.ts";

/** What a writer records about its file: everything but the path. */
export type ManagedOwner = Omit<ManagedFile, "path">;

// Staging files this process is writing now (absolute paths). A translate run rebuilds its
// EPUB, and so withdraws, while its workers write chapter files; their staging files are not
// leftovers. Another process cannot be writing: every writer holds the novel's lock.
const inFlight = new Set<string>();

/** `path` relative to the novel folder `root`, or null when it lies outside it (never recorded). */
export function novelPath(root: string, path: string): string | null {
	const rel = relative(root, resolve(path));
	const outside = rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
	return outside ? null : rel;
}

/**
 * Writes `path` through a staging file next to it. Records `path` as
 * `owner`'s and the staging name as `staging` first, runs `write(temp)`, then
 * renames the staging file into place (`move`, `fs.rename` by default) and
 * drops the staging record. On failure the staging file is removed and its
 * record dropped; a crash leaves the record, so cleanup removes the file. A
 * path outside the novel folder (`export --epub` elsewhere) is written the
 * same way and recorded nowhere: cleanup never deletes outside the novel.
 */
export async function writeStaged(
	workspace: Workspace,
	path: string,
	owner: ManagedOwner,
	write: (temp: string) => Promise<void>,
	move: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
	const { store, paths } = workspace;
	const temp = `${path}.${randomUUID()}.tmp`;
	const target = novelPath(paths.root, path);
	const staging = novelPath(paths.root, temp);
	if (target !== null) store.recordFile({ ...owner, path: target });
	if (staging !== null) store.recordFile({ ...owner, path: staging, kind: "staging" });
	const unstage = () => {
		inFlight.delete(resolve(temp));
		if (staging !== null) store.forgetFile(staging);
	};
	inFlight.add(resolve(temp));
	try {
		await mkdir(dirname(path), { recursive: true });
		await write(temp);
		await move(temp, path);
	} catch (error) {
		// A staging file that cannot be removed keeps its record, so cleanup tries again.
		await rm(temp, { force: true }).catch(() => undefined);
		if (existsSync(temp)) inFlight.delete(resolve(temp));
		else unstage();
		throw error;
	}
	unstage();
}

/** `writeStaged` of `content`: the atomic write of a file Tsuzuki owns. */
export function writeManaged(
	workspace: Workspace,
	path: string,
	owner: ManagedOwner,
	content: string,
): Promise<void> {
	return writeStaged(workspace, path, owner, (temp) => writeFile(temp, content));
}

/**
 * Deletes a recorded file (one `store.managedFiles()` listed) while it is
 * still Tsuzuki's: a regular file by `lstat`, so a link is never followed,
 * whose real folder stays inside the novel (`staysInside`). Never deletes a
 * folder. Drops the record once nothing of Tsuzuki's is at the path: the file
 * deleted or gone, or replaced by a link or a folder, which are the owner's.
 * A staging file this process is still writing is left alone. Throws when
 * the delete itself fails, and the record stays.
 */
export async function removeManaged(workspace: Workspace, { path }: ManagedFile): Promise<void> {
	const { store, paths } = workspace;
	const full = resolve(paths.root, path);
	if (inFlight.has(full)) return;
	const ours =
		novelPath(paths.root, full) !== null &&
		lstatSync(full, { throwIfNoEntry: false })?.isFile() === true &&
		staysInside(paths.root, full);
	if (ours) {
		await unlink(full).catch((error: unknown) => {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		});
	}
	store.forgetFile(path);
}
