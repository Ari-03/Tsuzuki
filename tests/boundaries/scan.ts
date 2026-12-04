// Source scanning for the boundary tests: each rule names a call that may
// appear only in certain files, and these helpers find where it does appear.

import { join, relative } from "node:path";
import { Glob } from "bun";

/** The repository root. */
export const ROOT = join(import.meta.dir, "..", "..");

// Tests may reach past a boundary to check what it guards; generated and built code is not ours.
const SKIPPED = /(\.test\.tsx?|\.e2e\.ts|\.gen\.ts)$|\/node_modules\/|^ui\/dist\//;

/** Repository-relative paths of the source files under `folder` matching `pattern`. */
export function sourceFiles(folder: string, pattern = "**/*.{ts,tsx}"): string[] {
	const files = [...new Glob(pattern).scanSync({ cwd: join(ROOT, folder) })];
	return files
		.map((file) => relative(ROOT, join(ROOT, folder, file)))
		.filter((file) => !SKIPPED.test(file))
		.sort();
}

/** Every `file:line` of `files` whose line matches `pattern`. */
export async function findUses(files: string[], pattern: RegExp): Promise<string[]> {
	const uses: string[] = [];
	for (const file of files) {
		const lines = (await Bun.file(join(ROOT, file)).text()).split("\n");
		lines.forEach((line, i) => {
			if (pattern.test(line)) uses.push(`${file}:${i + 1}`);
		});
	}
	return uses;
}
