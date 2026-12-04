// The translate worker's chapter file: out/chapters/<index>.md follows the
// chapter's released row after every save (ADR 0002). It lives here, not in
// src/app/export.ts, so the worker needs nothing from the app layer; the
// export writes its chapter files through it too.

import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import { chapterFileName } from "../ingest/index.ts";
import { removeManaged, writeManaged } from "../store/index.ts";

/**
 * Writes raw chapter `rawIndex`'s file from its released `done` or `flagged`
 * row, recorded as Tsuzuki's before it is written. With no such row (a job
 * that drained after a raise saved a stale row) it deletes the chapter's
 * recorded files instead; a file Tsuzuki did not record is never touched.
 * The translate worker calls it after each save, and `exportBook` for every
 * chapter it exports.
 */
export async function writeChapterOutput(workspace: Workspace, rawIndex: number): Promise<void> {
	const { store, paths } = workspace;
	const row = store.releasedTranslation(rawIndex, "translate");
	if (row?.status === "done" || row?.status === "flagged") {
		const path = join(paths.chaptersDir, chapterFileName(rawIndex, store.chapterCount("raw")));
		const content = row.text.endsWith("\n") ? row.text : `${row.text}\n`;
		await writeManaged(workspace, path, { kind: "chapter", runId: null, rawIndex }, content);
		return;
	}
	for (const file of store.managedFiles()) {
		if (file.kind === "chapter" && file.rawIndex === rawIndex) {
			await removeManaged(workspace, file);
		}
	}
}
