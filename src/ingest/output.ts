// Chapter file names and the EPUB writer. The callers in src/translate and
// src/app record each path in the store before writing it (src/store/managed.ts).

import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { Epub } from "@storyteller-platform/epub";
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
 * per chapter in the given order and a nav document listing every title, at
 * `path`, a new staging name the caller then renames into place. Nothing is
 * left behind when it throws.
 */
export async function writeEpub(
	path: string,
	book: { title: string; author: string | null },
	chapters: OutputChapter[],
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	try {
		const epub = await Epub.create(path, {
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
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	}
}
