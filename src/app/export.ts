// Rewrites out/chapters/*.md and builds the EPUB from the database. The CLI's
// `export` and translate's EPUB rebuilds call it; `exportNovel` adds the remembered
// "fan-translated chapters first" choice. The caller decides about the lock.

import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import {
	buildEpub,
	chapterFileName,
	type OutputChapter,
	writeChapterFile,
} from "../ingest/index.ts";
import { translateStart } from "../translate/index.ts";

/** Options of `exportBook`. `epubPath` null writes the workspace's default EPUB. */
export type ExportOptions = { withHuman: boolean; epubPath: string | null };

const HEADING = /^\s*#\s+([^\n]+)/;
// Names the chapter writer produces (zero-padded to at least 4 digits); any other file is the user's.
const CHAPTER_FILE = /^\d{4,}\.md$/;

/**
 * Writes a markdown file for every current `done` or `flagged` translation
 * and builds the EPUB from all current translate rows, in raw order. Refused
 * and blocked chapters, and pending chapters between two exported ones (with
 * `withHuman`, between the end of the human translation and the last exported
 * one), get a one-line placeholder in the EPUB so a gap is never silent. Any other
 * chapter file (left from a translation that is no longer current) is
 * deleted. `withHuman` puts the human chapters first, followed by the
 * translations after the human translation ends. Builds nothing, and deletes
 * the default EPUB, when there are no translations.
 */
export async function exportBook(
	workspace: Workspace,
	options: ExportOptions,
): Promise<{ chapters: number; epubPath: string | null }> {
	const { store, paths, config } = workspace;
	const rawCount = store.chapterCount("raw");
	const machine: OutputChapter[] = [];
	for (const info of store.listTranslations("translate")) {
		const translation = store.currentTranslation(info.rawIndex, "translate");
		const chapter = store.getChapter("raw", info.rawIndex);
		if (!translation || !chapter) continue;
		const fallbackTitle = chapter.title;
		switch (translation.status) {
			case "done":
			case "flagged": {
				const title = HEADING.exec(translation.text)?.[1]?.trim() ?? fallbackTitle;
				const output = { index: chapter.index, title, markdown: translation.text };
				await writeChapterFile(paths.chaptersDir, output, rawCount);
				machine.push(output);
				break;
			}
			case "refused":
				machine.push({
					index: chapter.index,
					title: fallbackTitle,
					markdown: `# ${fallbackTitle}\n\n*Chapter ${chapter.index} is not translated: the model refused it (${translation.refusedBy.join(", ")}).*`,
				});
				break;
			case "blocked":
				machine.push({
					index: chapter.index,
					title: fallbackTitle,
					markdown: `# ${fallbackTitle}\n\n*Chapter ${chapter.index} is not translated: ${
						translation.reason === "content-check-refused"
							? "the content check was refused, so it was not sent"
							: translation.attempts === 0
								? "it was blocked before sending because it was flagged for sexual content involving minors"
								: "the model declined it as sexual content involving minors, and it was not sent again"
					}.*`,
				});
				break;
		}
	}
	// A chapter with no current row between two exported ones (not checked, or failed) is a gap too.
	// With the human chapters first, the gaps start where the human translation ends.
	const start = translateStart(store.getAlignment());
	const exported = new Set(machine.map((c) => c.index));
	const last = Math.max(0, ...exported);
	const first = options.withHuman ? start : Math.min(...exported);
	for (let index = first; index < last; index++) {
		const chapter = exported.has(index) ? null : store.getChapter("raw", index);
		if (!chapter) continue;
		machine.push({
			index,
			title: chapter.title,
			markdown: `# ${chapter.title}\n\n*Chapter ${index} is not translated yet.*`,
		});
	}
	machine.sort((a, b) => a.index - b.index);
	// A refused, blocked or invalidated chapter may still have the file of an earlier translation.
	// Checked against the store file by file, so a chapter a running translate just saved keeps its file.
	for (const name of await readdir(paths.chaptersDir).catch(() => [])) {
		if (!CHAPTER_FILE.test(name)) continue;
		const index = Number.parseInt(name, 10);
		const status = store.currentTranslation(index, "translate")?.status;
		const current =
			name === chapterFileName(index, rawCount) && (status === "done" || status === "flagged");
		if (!current) await rm(join(paths.chaptersDir, name), { force: true });
	}
	if (machine.length === 0) {
		await rm(paths.epub, { force: true });
		return { chapters: 0, epubPath: null };
	}

	let chapters = machine;
	if (options.withHuman) {
		const human = store.listChapters("human").flatMap((info) => {
			const chapter = store.getChapter("human", info.index);
			return chapter
				? [
						{
							index: chapter.index,
							title: chapter.title,
							markdown: `# ${chapter.title}\n\n${chapter.text}`,
						},
					]
				: [];
		});
		chapters = [...human, ...machine.filter((c) => c.index >= start)];
	}
	const epubPath = options.epubPath ?? paths.epub;
	await buildEpub(epubPath, { title: config.book.title, author: config.book.author }, chapters);
	return { chapters: chapters.length, epubPath };
}

/** Options of `exportNovel`. `withHuman` null keeps the choice tsuzuki.json last saved. */
export type ExportNovelOptions = { withHuman: boolean | null; epubPath: string | null };

/**
 * Saves a changed `withHuman` choice to tsuzuki.json, then runs `exportBook` with the
 * choice now in force. Saving writes tsuzuki.json, so a caller passing a choice holds the lock.
 */
export async function exportNovel(
	workspace: Workspace,
	options: ExportNovelOptions,
): Promise<{ chapters: number; epubPath: string | null }> {
	const { config } = workspace;
	if (options.withHuman !== null && options.withHuman !== config.export.withHuman) {
		workspace.saveConfig({ ...config, export: { withHuman: options.withHuman } });
	}
	return exportBook(workspace, {
		withHuman: workspace.config.export.withHuman,
		epubPath: options.epubPath,
	});
}
