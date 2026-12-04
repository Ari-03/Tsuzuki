// `tsuzuki export`: rewrite out/chapters/*.md and rebuild the EPUB from the database.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Workspace } from "../../core/store.ts";
import {
	buildEpub,
	chapterFileName,
	type OutputChapter,
	writeChapterFile,
} from "../../ingest/index.ts";
import { translateStart } from "../../translate/index.ts";
import { type Command, parseFlags, print, withWorkspace } from "../context.ts";

/** Options of `exportBook`. `epubPath` null writes the workspace's default EPUB. */
export type ExportOptions = { withHuman: boolean; epubPath: string | null };

const HEADING = /^\s*#\s+([^\n]+)/;

/**
 * Writes a markdown file for every current `done` or `flagged` translation
 * and builds the EPUB from all current translate rows, in raw order. Refused
 * and blocked chapters get a one-line placeholder in the EPUB so a gap is
 * never silent, and lose any chapter file left from an earlier translation. `withHuman` puts the human chapters first, followed by the
 * translations after the human translation ends. Builds nothing when there
 * are no translations.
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
		if (translation.status === "refused" || translation.status === "blocked") {
			// A chapter refused or blocked on retry may still have the file of its earlier translation.
			await rm(join(paths.chaptersDir, chapterFileName(chapter.index, rawCount)), { force: true });
		}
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
					markdown: `# ${fallbackTitle}\n\n*Chapter ${chapter.index} is not translated: it was blocked before sending because the prepass flagged sexual content involving minors.*`,
				});
				break;
		}
	}
	if (machine.length === 0) return { chapters: 0, epubPath: null };

	let chapters = machine;
	if (options.withHuman) {
		const start = translateStart(store.getAlignment());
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

/** Rewrites the chapter files and the EPUB. */
export const exportCommand: Command = {
	name: "export",
	summary: "Rewrite the chapter files and rebuild the EPUB",
	usage: `Usage: tsuzuki export [-C <dir>] [--with-human] [--epub <path>]

Rewrites out/chapters/*.md and rebuilds the EPUB from the translations in the database.
Refused and blocked chapters appear as a one-line placeholder.

  --with-human        Put the human-translated chapters first
  --epub <path>       Write the EPUB here (default: out/<title>.epub)`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			"with-human": { type: "boolean" },
			epub: { type: "string" },
		});
		return withWorkspace(values, async (workspace) => {
			const result = await exportBook(workspace, {
				withHuman: values["with-human"] ?? false,
				epubPath: values.epub ?? null,
			});
			if (result.epubPath === null) {
				throw new Error("Nothing translated yet. Run `tsuzuki translate` first.");
			}
			print(cli, `Wrote ${result.chapters} chapters to ${result.epubPath}.`);
			print(cli, `Chapter files are in ${workspace.paths.chaptersDir}.`);
			return 0;
		});
	},
};
