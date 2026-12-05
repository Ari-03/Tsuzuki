// The files Tsuzuki writes in a novel folder, and the one way it deletes them
// (ADR 0002). A writer records the staging name it writes first, and after
// the rename the published path with the sha256 of its bytes. Cleanup deletes
// a recorded path only while the file there is still those bytes, reached
// without a link: never a file the owner put there or put in its place, never
// through a link, never a folder.
//
// Writes and deletes of one novel's managed files run one at a time in this
// process (`withManagedFiles`); other processes are shut out by the novel's lock.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ManagedFile, Workspace } from "../core/store.ts";

/** What a writer records about its file: everything but the path and the hash. */
export type ManagedOwner = Omit<ManagedFile, "path" | "sha256">;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// The tail of each novel's queue (by its folder), and the novels whose turn is running now.
const queues = new Map<string, Promise<void>>();
const held = new Set<string>();

const novelKey = (workspace: Workspace) => resolve(workspace.paths.root);

/**
 * Runs `work` once every earlier `withManagedFiles` of this novel in this
 * process has finished, and holds the next one until it is done (U64). Every
 * writer and every withdrawal takes it, so a writer that decides what to
 * publish inside `work` decides on the state withdrawal will see, and a
 * withdrawal never forgets a path while its writer is still publishing it.
 * `writeStaged` and `removeManaged` throw outside it. Not reentrant: `work`
 * must not call it again.
 */
export async function withManagedFiles<T>(
	workspace: Workspace,
	work: () => Promise<T>,
): Promise<T> {
	const key = novelKey(workspace);
	const before = queues.get(key) ?? Promise.resolve();
	const turn = Promise.withResolvers<void>();
	const tail = before.then(() => turn.promise);
	queues.set(key, tail);
	await before;
	held.add(key);
	try {
		return await work();
	} finally {
		held.delete(key);
		turn.resolve();
		if (queues.get(key) === tail) queues.delete(key);
	}
}

function requireTurn(workspace: Workspace, what: string): void {
	if (!held.has(novelKey(workspace))) throw new Error(`${what} runs inside withManagedFiles.`);
}

/** `path` relative to the novel folder `root`, or null when it lies outside it (never recorded). */
export function novelPath(root: string, path: string): string | null {
	const rel = relative(root, resolve(path));
	const outside = rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
	return outside ? null : rel;
}

/**
 * True when the file at a recorded path is still the one Tsuzuki wrote: no
 * folder between the novel and the file is a link (its real folder is its
 * logical one, U63), the path itself is a regular file by `lstat`, and its
 * bytes hash to the recorded `sha256` (U62). A staging file is matched by
 * its random name alone, since a crash may leave it half written. A record
 * without a hash (from before schema 7) never matches.
 */
export function isManaged(workspace: Workspace, file: ManagedFile): boolean {
	const { root } = workspace.paths;
	const full = resolve(root, file.path);
	if (novelPath(root, full) === null) return false;
	try {
		if (realpathSync(dirname(full)) !== join(realpathSync(root), dirname(file.path))) return false;
		if (lstatSync(full, { throwIfNoEntry: false })?.isFile() !== true) return false;
		if (file.kind === "staging") return true;
		return file.sha256 !== null && sha256(readFileSync(full)) === file.sha256;
	} catch {
		return false;
	}
}

/**
 * The first folder between the novel and `path` (relative to the novel) that
 * is a link, or null when there is none, `path` lies outside the novel, or
 * the walk reaches a folder that does not exist yet (the write creates it, a
 * real folder). Writing through such a folder would publish a file where its
 * record does not lead, and cleanup would then refuse to delete it (U74).
 */
function linkedFolder(workspace: Workspace, path: string): string | null {
	const { root } = workspace.paths;
	const at = novelPath(root, path);
	if (at === null) return null;
	const parts = dirname(at)
		.split(sep)
		.filter((part) => part !== "" && part !== ".");
	for (let i = 1; i <= parts.length; i++) {
		const folder = parts.slice(0, i).join(sep);
		const stats = lstatSync(join(root, folder), { throwIfNoEntry: false });
		if (stats === undefined) return null;
		if (stats.isSymbolicLink()) return folder;
	}
	return null;
}

/**
 * Throws, naming the folder, when a folder between the novel and `path` is a
 * link (`linkedFolder`): every writer checks it before it creates anything.
 */
export function refuseLinkedFolder(workspace: Workspace, path: string): void {
	const folder = linkedFolder(workspace, path);
	if (folder === null) return;
	throw new Error(
		`"${folder}" in the novel folder is a link to another folder, so Tsuzuki will not write through it. Replace it with a real folder, then try again.`,
	);
}

/**
 * True when a file at `path`, inside the novel, is the owner's, so Tsuzuki
 * may not write over it: something is there, it is not a recorded file
 * Tsuzuki still matches (`isManaged`), and its bytes are not `hash`, the
 * sha256 of what Tsuzuki is about to publish there (null when not known
 * yet). The same bytes lose nothing when written over, and the write
 * records them as Tsuzuki's. A path outside the novel (`export --epub`
 * elsewhere) is the owner's own choice and never the owner's file here.
 * `records` is `store.managedFiles()`, passed in when checking many paths.
 */
export function ownerFileAt(
	workspace: Workspace,
	path: string,
	hash: string | null,
	records: ManagedFile[] = workspace.store.managedFiles(),
): boolean {
	const at = novelPath(workspace.paths.root, path);
	if (at === null) return false;
	const stats = lstatSync(path, { throwIfNoEntry: false });
	if (stats === undefined) return false;
	const record = records.find((file) => file.path === at);
	if (record !== undefined && isManaged(workspace, record)) return false;
	if (hash === null || !stats.isFile()) return true;
	try {
		return sha256(readFileSync(path)) !== hash;
	} catch {
		return true;
	}
}

/**
 * The sentence refusing a write over the owner's files at `paths` (inside the
 * novel): it names them and says to move them, and, for an EPUB, that another
 * path can be chosen instead.
 */
export function ownerFilesSentence(workspace: Workspace, paths: string[]): string {
	const { root } = workspace.paths;
	const names = paths.map((path) => `"${novelPath(root, path) ?? path}"`);
	const listed =
		names.length > 5
			? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`
			: names.join(", ");
	const one = names.length === 1;
	const epub = paths.some((path) => path.toLowerCase().endsWith(".epub"))
		? ", or choose another EPUB path with `tsuzuki export --epub <path>`"
		: "";
	return `Tsuzuki did not write ${listed} in the novel folder, so it will not write over ${one ? "it" : "them"}. Move ${one ? "that file" : "those files"} out of the way${epub}, then try again.`;
}

/**
 * Writes `path` through a staging file next to it, inside `withManagedFiles`.
 * Records the staging name first, runs `write(temp)`, renames the staging
 * file into place (`move`, `fs.rename` by default), then records `path` as
 * `owner`'s with the hash of the bytes it published, and drops the staging
 * record. It refuses, with `ownerFilesSentence`, to publish over a file of
 * the owner's at `path` (`ownerFileAt`, U62): the staging file is removed and
 * nothing else changes. It refuses, before creating anything, to write
 * through a folder inside the novel that is a link (`refuseLinkedFolder`,
 * U74), and checks again before the rename. A write or rename that fails
 * records no new path, removes the staging file and drops its record; a
 * crash leaves the staging record, so cleanup removes the file. A path
 * outside the novel folder (`export --epub` elsewhere) is written the same
 * way and recorded nowhere: cleanup never deletes outside the novel.
 */
export async function writeStaged(
	workspace: Workspace,
	path: string,
	owner: ManagedOwner,
	write: (temp: string) => Promise<void>,
	move: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
	requireTurn(workspace, "writeStaged");
	refuseLinkedFolder(workspace, path);
	const { store, paths } = workspace;
	const temp = `${path}.${randomUUID()}.tmp`;
	const target = novelPath(paths.root, path);
	const staging = novelPath(paths.root, temp);
	const record = (at: string, kind: ManagedFile["kind"], hash: string | null) =>
		store.recordFile({
			kind,
			runId: owner.runId,
			rawIndex: owner.rawIndex,
			path: at,
			sha256: hash,
		});
	if (staging !== null) record(staging, "staging", null);
	try {
		await mkdir(dirname(path), { recursive: true });
		await write(temp);
		const hash = sha256(await readFile(temp));
		// Checked inside the turn, just before the rename: no writer of this novel runs meanwhile.
		refuseLinkedFolder(workspace, path);
		if (ownerFileAt(workspace, path, hash)) throw new Error(ownerFilesSentence(workspace, [path]));
		await move(temp, path);
		if (target !== null) record(target, owner.kind, hash);
	} catch (error) {
		// A staging file that cannot be removed keeps its record, so cleanup tries again.
		await rm(temp, { force: true }).catch(() => undefined);
		if (staging !== null && !existsSync(temp)) store.forgetFile(staging);
		throw error;
	}
	if (staging !== null) store.forgetFile(staging);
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
 * still the one Tsuzuki wrote (`isManaged`), inside `withManagedFiles`.
 * Never deletes a folder or follows a link. Drops the record either way: a
 * file that no longer matches is the owner's and stays. Throws when the
 * delete itself fails, and the record stays.
 */
export async function removeManaged(workspace: Workspace, file: ManagedFile): Promise<void> {
	requireTurn(workspace, "removeManaged");
	if (isManaged(workspace, file)) {
		await unlink(resolve(workspace.paths.root, file.path)).catch((error: unknown) => {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		});
	}
	workspace.store.forgetFile(file.path);
}
