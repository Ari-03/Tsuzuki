// The translate worker's chapter file: out/chapters/<index>.md follows the
// chapter's released row after every save (ADR 0002). It lives here, not in
// src/app/export.ts, so the worker needs nothing from the app layer.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import { chapterFileName, chapterTitle, writeChapterFile } from "../ingest/index.ts";

/**
 * Writes raw chapter `rawIndex`'s file from its released `done` or `flagged`
 * row, or deletes the file when there is none (a job that drained after a
 * raise saved a stale row). The translate worker calls it after each save.
 */
export async function writeChapterOutput(workspace: Workspace, rawIndex: number): Promise<void> {
	const { store, paths } = workspace;
	const rawCount = store.chapterCount("raw");
	const row = store.releasedTranslation(rawIndex, "translate");
	if (row?.status === "done" || row?.status === "flagged") {
		await writeChapterFile(
			paths.chaptersDir,
			{ index: rawIndex, title: chapterTitle(row.text, rawIndex), markdown: row.text },
			rawCount,
		);
		return;
	}
	await rm(join(paths.chaptersDir, chapterFileName(rawIndex, rawCount)), { force: true });
}
