// File helpers shared by every module that writes into a novel folder.
// Contract file: only the architect changes it.

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Writes a file so readers see either the old content or the new, never a
 * partial file: write to a sibling temp file, then rename over the target.
 */
export async function writeFileAtomic(path: string, content: string | Uint8Array): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(temp, content);
	await rename(temp, path);
}
