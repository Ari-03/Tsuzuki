// B2 (docs/ui/round3.md): a file Tsuzuki keeps in a novel folder is read
// through `readInside` (src/core/fs.ts), which refuses a link that leads out.
// Uploads write the owner's own files, so they are excepted by name.

import { expect, test } from "bun:test";
import { findUses, sourceFiles } from "./scan.ts";

const EXCEPTED = ["ui/src/server/uploads.ts"];

test("the workspace, the eval stamp and the UI server read no file directly", async () => {
	const files = [
		"src/store/workspace.ts",
		"src/translate/eval-stamp.ts",
		...sourceFiles("ui/src/server"),
	].filter((file) => !EXCEPTED.includes(file));
	expect(await findUses(files, /\breadFileSync\b|\breadFile\(|\bBun\.file\(/)).toEqual([]);
});
