// Rewrites out/chapters/*.md and builds the EPUB from the database. The CLI's
// `export` and translate's EPUB rebuilds call it; `exportNovel` adds the remembered
// "fan-translated chapters first" choice. The caller decides about the lock.

import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Store, Workspace } from "../core/store.ts";
import { type ChapterNotes, isClean, type Translation } from "../core/types.ts";
import {
	buildEpub,
	chapterFileName,
	type OutputChapter,
	writeChapterFile,
} from "../ingest/index.ts";
import { rangeOf } from "../translate/chapters.ts";
import { translateStart } from "../translate/index.ts";

/** Options of `exportBook`. `epubPath` null writes the workspace's default EPUB. */
export type ExportOptions = { withHuman: boolean; epubPath: string | null };

/** What a built EPUB holds, chapter by kind. Placeholders count under the reason they stand in for. */
export type EpubCounts = {
	human: number;
	translated: number;
	flagged: number;
	refused: number;
	blocked: number;
	pending: number;
};

/**
 * The stamp of a built EPUB (ADR 0001): the clearance generation the build
 * read before anything else, the choice it was built with, and what it holds.
 * The file may be shown or served only while `generation` is current.
 */
export type EpubBuild = { generation: number; withHuman: boolean; counts: EpubCounts };

/** What `exportBook` built. `epubPath` and `counts` are null when there was nothing to build. */
export type ExportResult = { chapters: number; epubPath: string | null; counts: EpubCounts | null };

const HEADING = /^\s*#\s+([^\n]+)/;
// Names the chapter writer produces (zero-padded to at least 4 digits); any other file is the user's.
const CHAPTER_FILE = /^\d{4,}\.md$/;

// One meta row per EPUB path, so `export --epub` elsewhere never vouches for the default file.
const buildKey = (path: string) => `epub_build:${resolve(path)}`;

const isCounts = (value: unknown): value is EpubCounts =>
	typeof value === "object" &&
	value !== null &&
	["human", "translated", "flagged", "refused", "blocked", "pending"].every(
		(key) => typeof Reflect.get(value, key) === "number",
	);

/** The stamp of the EPUB at `path`, or null when it has none (never built, or built before stamps). */
export function epubBuild(store: Store, path: string): EpubBuild | null {
	const saved = store.getMeta(buildKey(path));
	if (!saved) return null;
	let value: unknown;
	try {
		value = JSON.parse(saved);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const generation: unknown = Reflect.get(value, "generation");
	const withHuman: unknown = Reflect.get(value, "withHuman");
	const counts: unknown = Reflect.get(value, "counts");
	return typeof generation === "number" && typeof withHuman === "boolean" && isCounts(counts)
		? { generation, withHuman, counts }
		: null;
}

/** True when the EPUB at `path` was built at the current clearance generation. */
export const epubCurrent = (store: Store, path: string) =>
	epubBuild(store, path)?.generation === store.clearance();

// Notes that are not clean block a chapter, whatever its translation row says.
const blockedBy = (notes: ChapterNotes | null) => notes !== null && !isClean(notes);

// One chapter of the book and what it counts as.
type BookChapter = OutputChapter & { kind: keyof EpubCounts };

// A placeholder names only the chapter's number: a blocked chapter's title is its text too.
// `why` null says the chapter is simply not translated yet.
const placeholder = (index: number, why: string | null): OutputChapter => ({
	index,
	title: `Chapter ${index}`,
	markdown: `# Chapter ${index}\n\n*Chapter ${index} is not translated${why === null ? " yet" : `: ${why}`}.*`,
});

function blockedWhy(notes: ChapterNotes | null, row: Translation | null): string {
	const reason =
		notes !== null && !isClean(notes)
			? notes.contentFlags.minorsInSexualContent
				? "minors-in-sexual-content"
				: "content-check-refused"
			: row?.status === "blocked"
				? row.reason
				: "minors-in-sexual-content";
	if (reason === "content-check-refused")
		return "the content check was refused, so it was not sent";
	return row?.status === "blocked" && row.attempts > 0
		? "the model declined it as sexual content involving minors, and it was not sent again"
		: "it was blocked because it was flagged for sexual content involving minors";
}

/**
 * Writes a markdown file for every current `done` or `flagged` translation of
 * a chapter that is not blocked, and builds the EPUB from all current
 * translate rows, in raw order. Notes that are not clean win over any row: a
 * chapter blocked after it was translated gets a placeholder, never its old
 * text. Refused and blocked chapters, and pending chapters between two
 * exported ones (with `withHuman`, between the end of the human translation
 * and the last exported one), get a one-line placeholder that names only the
 * chapter number, so a gap is never silent. With `withHuman`, the human
 * chapters come first, and those aligned with a blocked raw chapter are
 * placeholders too. Any other chapter file is deleted. Builds nothing, and
 * deletes the default EPUB, when there are no translations.
 *
 * The EPUB's stamp (`epubBuild`) is cleared before the file is written and set
 * after, with the generation read before anything else, so a file is served
 * only while nothing it was built from has lost clearance.
 */
export async function exportBook(
	workspace: Workspace,
	options: ExportOptions,
): Promise<ExportResult> {
	const { store, paths, config } = workspace;
	const generation = store.clearance();
	const epubPath = options.epubPath ?? paths.epub;
	const rawCount = store.chapterCount("raw");
	const notesOf = new Map(store.listNotes().map((n) => [n.rawIndex, n]));
	const blocked = (index: number) => blockedBy(notesOf.get(index) ?? null);
	const machine: BookChapter[] = [];
	for (const info of store.listTranslations("translate")) {
		const translation = store.currentTranslation(info.rawIndex, "translate");
		const chapter = store.getChapter("raw", info.rawIndex);
		if (!translation || !chapter) continue;
		const notes = notesOf.get(chapter.index) ?? null;
		if (blockedBy(notes) || translation.status === "blocked") {
			machine.push({
				...placeholder(chapter.index, blockedWhy(notes, translation)),
				kind: "blocked",
			});
			continue;
		}
		switch (translation.status) {
			case "done":
			case "flagged": {
				const title = HEADING.exec(translation.text)?.[1]?.trim() ?? chapter.title;
				const output = { index: chapter.index, title, markdown: translation.text };
				await writeChapterFile(paths.chaptersDir, output, rawCount);
				machine.push({ ...output, kind: translation.status === "done" ? "translated" : "flagged" });
				break;
			}
			case "refused":
				machine.push({
					...placeholder(
						chapter.index,
						`the model refused it (${translation.refusedBy.join(", ")})`,
					),
					kind: "refused",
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
		if (exported.has(index) || store.getChapter("raw", index) === null) continue;
		machine.push(
			blocked(index)
				? { ...placeholder(index, blockedWhy(notesOf.get(index) ?? null, null)), kind: "blocked" }
				: { ...placeholder(index, null), kind: "pending" },
		);
	}
	machine.sort((a, b) => a.index - b.index);
	// A refused, blocked or invalidated chapter may still have the file of an earlier translation.
	// Checked against the store file by file, so a chapter a running translate just saved keeps its file.
	for (const name of await readdir(paths.chaptersDir).catch(() => [])) {
		if (!CHAPTER_FILE.test(name)) continue;
		const index = Number.parseInt(name, 10);
		const status = store.currentTranslation(index, "translate")?.status;
		const current =
			name === chapterFileName(index, rawCount) &&
			(status === "done" || status === "flagged") &&
			!blockedBy(store.getNotes(index));
		if (!current) await rm(join(paths.chaptersDir, name), { force: true });
	}
	store.setMeta(buildKey(epubPath), "");
	if (machine.length === 0) {
		await rm(paths.epub, { force: true });
		return { chapters: 0, epubPath: null, counts: null };
	}

	let chapters = machine;
	if (options.withHuman) {
		// Human chapters aligned with a blocked raw chapter are withheld like the raw one.
		const withheld = new Set(
			store
				.getAlignment()
				.flatMap((g) =>
					g.raw && g.human && rangeOf(g.raw.from, g.raw.to).some(blocked)
						? rangeOf(g.human.from, g.human.to)
						: [],
				),
		);
		const human = store.listChapters("human").flatMap((info): BookChapter[] => {
			if (withheld.has(info.index)) {
				return [
					{
						...placeholder(info.index, "it belongs to a blocked chapter"),
						kind: "blocked",
					},
				];
			}
			const chapter = store.getChapter("human", info.index);
			return chapter
				? [
						{
							index: chapter.index,
							title: chapter.title,
							markdown: `# ${chapter.title}\n\n${chapter.text}`,
							kind: "human",
						},
					]
				: [];
		});
		chapters = [...human, ...machine.filter((c) => c.index >= start)];
	}
	const counts: EpubCounts = {
		human: 0,
		translated: 0,
		flagged: 0,
		refused: 0,
		blocked: 0,
		pending: 0,
	};
	for (const chapter of chapters) counts[chapter.kind] += 1;
	await buildEpub(epubPath, { title: config.book.title, author: config.book.author }, chapters);
	const build: EpubBuild = { generation, withHuman: options.withHuman, counts };
	store.setMeta(buildKey(epubPath), JSON.stringify(build));
	return { chapters: chapters.length, epubPath, counts };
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
): Promise<ExportResult> {
	const { config } = workspace;
	if (options.withHuman !== null && options.withHuman !== config.export.withHuman) {
		workspace.saveConfig({ ...config, export: { withHuman: options.withHuman } });
	}
	return exportBook(workspace, {
		withHuman: workspace.config.export.withHuman,
		epubPath: options.epubPath,
	});
}
