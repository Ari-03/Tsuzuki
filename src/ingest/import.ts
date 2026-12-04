// Reads an EPUB or a folder of chapter files into plain chapters. Never writes
// to the owner's files.

import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { Epub, type EpubReader, EpubVersionError } from "@storyteller-platform/epub";
import type { Chapter, ImportResult, Side } from "../core/types.ts";
import { htmlToText } from "./html.ts";

type Draft = Pick<Chapter, "title" | "text" | "sourceRef">;
type Skipped = ImportResult["skipped"];

const DEFAULT_MIN_CHARS = 200;
const FOLDER_EXTENSIONS = new Set([".txt", ".md", ".html", ".htm"]);
const HTML_EXTENSIONS = new Set([".html", ".htm", ".xhtml"]);
// A first line this short (in characters) that does not end like a sentence is the title.
const TITLE_LINE_MAX = 30;
const SENTENCE_END = /[。！？…」』.!?"]$/;

const stem = (name: string) => basename(name, extname(name));

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// `sha256` covers the text alone: the store compares titles on their own, and an EPUB
// manifest names a fan chapter by its title and text together (app/export.ts).
const toChapters = (side: Side, drafts: Draft[]): Chapter[] =>
	drafts.map((draft, i) => ({ side, index: i + 1, ...draft, sha256: sha256(draft.text) }));

/** Parses HTML and drops the leading paragraph when it repeats the title. */
function htmlChapter(html: string, fallbackTitle: string): { title: string; text: string } {
	const parsed = htmlToText(html);
	const title = parsed.title ?? fallbackTitle;
	const [first, ...rest] = parsed.text.split("\n\n");
	return { title, text: first === title ? rest.join("\n\n") : parsed.text };
}

/**
 * Plain text or markdown: a leading `#` heading, or a short first line that
 * is not a sentence, becomes the title. Paragraphs split on blank lines, or on single newlines when the
 * file has no blank lines.
 */
function plainChapter(content: string, fallbackTitle: string): { title: string; text: string } {
	let lines = content.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
	let title: string | null = null;
	const firstIndex = lines.findIndex((line) => line.trim() !== "");
	const first = lines[firstIndex]?.trim() ?? "";
	const rest = lines.slice(firstIndex + 1);
	const heading = /^#{1,6}\s+(.+)$/.exec(first)?.[1];
	if (heading) title = heading.replace(/\s+#+$/, "").trim();
	else if (
		first &&
		first.length <= TITLE_LINE_MAX &&
		!SENTENCE_END.test(first) &&
		rest.some((line) => line.trim())
	) {
		title = first;
	}
	if (title !== null) lines = rest;

	const body = lines.join("\n").trim();
	const blocks = /\n\s*\n/.test(body) ? body.split(/\n\s*\n/) : body.split("\n");
	const paragraphs = blocks
		.map((block) =>
			block
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean)
				.join("\n"),
		)
		.filter(Boolean);
	return { title: title ?? fallbackTitle, text: paragraphs.join("\n\n") };
}

const firstInteger = (name: string) => {
	const match = /\d+/.exec(name);
	return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
};

async function importFolder(dir: string, side: Side): Promise<ImportResult> {
	const entries = await readdir(dir, { withFileTypes: true });
	entries.sort(
		(a, b) => firstInteger(a.name) - firstInteger(b.name) || a.name.localeCompare(b.name),
	);
	const drafts: Draft[] = [];
	const skipped: Skipped = [];
	for (const entry of entries) {
		const ext = extname(entry.name).toLowerCase();
		if (!entry.isFile()) {
			skipped.push({ sourceRef: entry.name, reason: "not a file" });
			continue;
		}
		if (!FOLDER_EXTENSIONS.has(ext)) {
			skipped.push({ sourceRef: entry.name, reason: `unsupported file type ${ext || "(none)"}` });
			continue;
		}
		const content = await readFile(join(dir, entry.name), "utf-8");
		const chapter = HTML_EXTENSIONS.has(ext)
			? htmlChapter(content, stem(entry.name))
			: plainChapter(content, stem(entry.name));
		if (!chapter.text) skipped.push({ sourceRef: entry.name, reason: "no text" });
		else drafts.push({ ...chapter, sourceRef: entry.name });
	}
	return { title: null, author: null, chapters: toChapters(side, drafts), skipped };
}

// EPUB 2 files are upgraded into a copy inside `tempDir`; the input is only ever read.
async function openEpub(path: string, tempDir: string): Promise<EpubReader> {
	try {
		return await Epub.from(path, { readonly: true });
	} catch (error) {
		if (!(error instanceof EpubVersionError)) throw error;
		return Epub.upgrade(path, { outputPath: join(tempDir, "upgraded.epub") });
	}
}

async function importEpub(path: string, side: Side, minChars: number): Promise<ImportResult> {
	const tempDir = await mkdtemp(join(tmpdir(), "tsuzuki-import-"));
	try {
		const epub = await openEpub(path, tempDir);
		try {
			const drafts: Draft[] = [];
			const skipped: Skipped = [];
			for (const item of await epub.getSpineItems()) {
				const sourceRef = item.href;
				if (item.properties?.includes("nav")) {
					skipped.push({ sourceRef, reason: "navigation document" });
					continue;
				}
				if (item.mediaType && !item.mediaType.includes("html")) {
					skipped.push({ sourceRef, reason: `not an XHTML document (${item.mediaType})` });
					continue;
				}
				const html = await epub.readItemContents(item.id, "utf-8");
				const chapter = htmlChapter(html, stem(item.href));
				if (chapter.text.length < minChars) {
					skipped.push({
						sourceRef,
						reason: `${chapter.text.length} characters, under the minimum of ${minChars}`,
					});
				} else drafts.push({ ...chapter, sourceRef });
			}
			const [creator] = await epub.getCreators();
			return {
				title: await epub.getTitle(),
				author: creator?.name ?? null,
				chapters: toChapters(side, drafts),
				skipped,
			};
		} finally {
			epub.discardAndClose();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

/**
 * Loads chapters from a `.epub` file or a folder of `.txt`, `.md`, `.html`
 * and `.htm` files. EPUB spine items under `minChars` (default 200) and the
 * nav document are listed in `skipped`, as are unsupported folder entries.
 */
export async function importPath(
	path: string,
	side: Side,
	options: { minChars?: number } = {},
): Promise<ImportResult> {
	if (extname(path).toLowerCase() === ".epub") {
		return importEpub(path, side, options.minChars ?? DEFAULT_MIN_CHARS);
	}
	if ((await stat(path)).isDirectory()) return importFolder(path, side);
	throw new Error(`Cannot import ${path}: expected an .epub file or a folder of chapter files`);
}
