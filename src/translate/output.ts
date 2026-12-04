// The translate worker's chapter file: out/chapters/<index>.md follows the
// chapter's released row after every save (ADR 0002). It lives here, not in
// src/app/export.ts, so the worker needs nothing from the app layer; the
// export writes its chapter files through it too.

import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import { chapterFileName } from "../ingest/index.ts";
import { removeManaged, withManagedFiles, writeManaged } from "../store/index.ts";

/**
 * Writes raw chapter `rawIndex`'s file from its released `done` or `flagged`
 * row (`chapterOutput`), recorded as Tsuzuki's (`writeManaged`), and refuses
 * to write over a file of the owner's there (`writeStaged`). With no such row (a job that
 * drained after a raise saved a stale row) it deletes the chapter's recorded
 * files instead; a file Tsuzuki did not write is never touched. The row is
 * read inside `withManagedFiles`, so a writer that waited behind a build or a
 * withdrawal publishes what is released when it writes (U64). The translate
 * worker calls it after each save, and `exportBook` for every chapter it exports.
 */
export function writeChapterOutput(workspace: Workspace, rawIndex: number): Promise<void> {
	return withManagedFiles(workspace, async () => {
		const { store } = workspace;
		const output = chapterOutput(workspace, rawIndex);
		if (output !== null) {
			const owner = { kind: "chapter", runId: null, rawIndex } as const;
			await writeManaged(workspace, output.path, owner, output.content);
			return;
		}
		for (const file of store.managedFiles()) {
			if (file.kind === "chapter" && file.rawIndex === rawIndex) {
				await removeManaged(workspace, file);
			}
		}
	});
}

/**
 * Where raw chapter `rawIndex`'s file goes and what it holds, from its
 * released `done` or `flagged` row; null when it has no such row.
 */
export function chapterOutput(
	workspace: Workspace,
	rawIndex: number,
): { path: string; content: string } | null {
	const { store, paths } = workspace;
	const row = store.releasedTranslation(rawIndex, "translate");
	if (row?.status !== "done" && row?.status !== "flagged") return null;
	return {
		path: join(paths.chaptersDir, chapterFileName(rawIndex, store.chapterCount("raw"))),
		content: row.text.endsWith("\n") ? row.text : `${row.text}\n`,
	};
}
