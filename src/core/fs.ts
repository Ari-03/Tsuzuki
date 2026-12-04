// File helpers shared by every module that writes into a novel folder.
// Contract file: only the architect changes it.

import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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
