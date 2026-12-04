// B1 (docs/ui/round3.md): text that may be shown leaves the store only through
// the release reads. The latest row, stale or not, is for the translate step's
// bookkeeping; a raw or fan chapter is shown or exported only as released.

import { expect, test } from "bun:test";
import { findUses, sourceFiles } from "./scan.ts";

const LATEST_ALLOWED = [
	"src/core/store.ts",
	"src/store/db.ts",
	"src/translate/step.ts",
	"src/app/runs.ts",
];

test("latestTranslation is called only by the translate step, the runs layer and the store", async () => {
	const files = [...sourceFiles("src"), ...sourceFiles("ui/src")].filter(
		(file) => !LATEST_ALLOWED.includes(file),
	);
	expect(await findUses(files, /\blatestTranslation\(/)).toEqual([]);
});

test("currentTranslation is gone", async () => {
	const files = [...sourceFiles("src"), ...sourceFiles("ui/src")];
	expect(await findUses(files, /\bcurrentTranslation\b/)).toEqual([]);
});

test("the UI and the export read chapters through releasedChapter, never the store's getChapter", async () => {
	const files = [...sourceFiles("ui/src"), "src/app/export.ts"];
	expect(await findUses(files, /\.getChapter\(/)).toEqual([]);
});
