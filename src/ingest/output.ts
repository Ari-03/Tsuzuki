// Chapter markdown files and the rebuilt EPUB.

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import { writeFileAtomic } from "../core/fs.ts";
import { escapeXml, markdownToXhtml } from "./markdown.ts";

/** One translated chapter ready for output. `markdown` starts with `# <title>`. */
export type OutputChapter = { index: number; title: string; markdown: string };

const HEADING = /^\s*#\s+([^\n]+)/;

/** A translation's title: its leading `# ` heading, or `Chapter <index>` when it has none. */
export function chapterTitle(markdown: string, index: number): string {
	return HEADING.exec(markdown)?.[1]?.trim() ?? `Chapter ${index}`;
}

const padIndex = (index: number, total: number) =>
	String(index).padStart(Math.max(4, String(total).length), "0");

/** `0007.md` for chapter 7 of 180, `00007.md` for chapter 7 of 12000. */
export function chapterFileName(index: number, total: number): string {
	return `${padIndex(index, total)}.md`;
}

/** Writes one chapter's markdown atomically into `chaptersDir` and returns its path. */
export async function writeChapterFile(
	chaptersDir: string,
	chapter: OutputChapter,
	total: number,
): Promise<string> {
	const path = join(chaptersDir, chapterFileName(chapter.index, total));
	const content = chapter.markdown.endsWith("\n") ? chapter.markdown : `${chapter.markdown}\n`;
	await writeFileAtomic(path, content);
	return path;
}

const xhtmlDocument = (title: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
<head><title>${escapeXml(title)}</title></head>
<body>
${body}
</body>
</html>
`;

/**
 * Writes an EPUB 3 (language en, random UUID identifier) with one XHTML item
 * per chapter in the given order and a nav document listing every title, to
 * a new temp file next to `path`, and returns the temp file's path. The caller
 * renames it into place, or removes it. Unique per call, so two builds of one
 * book never write each other's file. Nothing is left behind when it throws.
 */
export async function writeEpubTemp(
	path: string,
	book: { title: string; author: string | null },
	chapters: OutputChapter[],
): Promise<string> {
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		const epub = await Epub.create(temp, {
			title: book.title,
			language: new Intl.Locale("en"),
			identifier: `urn:uuid:${randomUUID()}`,
			creators: book.author ? [{ name: book.author }] : [],
		});
		const items = chapters.map((chapter, i) => {
			const n = padIndex(i + 1, chapters.length);
			return { chapter, id: `ch${n}`, href: `text/${n}.xhtml` };
		});
		const toc = items
			.map(({ chapter, href }) => `<li><a href="${href}">${escapeXml(chapter.title)}</a></li>`)
			.join("\n");
		await epub.addManifestItem(
			{ id: "nav", href: "nav.xhtml", mediaType: "application/xhtml+xml", properties: ["nav"] },
			xhtmlDocument(
				book.title,
				`<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>\n${toc}\n</ol></nav>`,
			),
			"utf-8",
		);
		for (const { chapter, id, href } of items) {
			await epub.addManifestItem(
				{ id, href, mediaType: "application/xhtml+xml" },
				xhtmlDocument(chapter.title, markdownToXhtml(chapter.markdown)),
				"utf-8",
			);
			await epub.addSpineItem(id);
		}
		await epub.saveAndClose();
		return temp;
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}

/** Builds the EPUB (`writeEpubTemp`) and renames it over `path`. */
export async function buildEpub(
	path: string,
	book: { title: string; author: string | null },
	chapters: OutputChapter[],
): Promise<void> {
	const temp = await writeEpubTemp(path, book, chapters);
	try {
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}
