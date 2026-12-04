// Files uploaded from the import page (DESIGN section 8). The browser never
// names a path on disk: every file is reduced to its base name, only chapter
// file types are kept, and the server writes only under
// <novel>/imports/<side>/, which the existing importer then reads.

import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import { staysInside } from "../../../src/core/fs.ts";
import type { ImportResult, Side } from "../../../src/core/types.ts";

/** The most files one side may have in one upload. */
export const MAX_UPLOAD_FILES = 20_000;

const CHAPTER_EXTENSIONS = new Set([".txt", ".md", ".html", ".htm"]);
const NOT_A_CHAPTER_FILE = "only .epub, .txt, .md, .html and .htm files are read";

/** Files the upload left out, each with the reason, in the importer's own shape. */
export type Dropped = ImportResult["skipped"];

/** What `sortUpload` keeps: one EPUB, or chapter files, under their base names. */
export type SortedUpload = {
	kind: "epub" | "folder";
	files: { name: string; file: File }[];
	dropped: Dropped;
};

/** Where a side's uploaded files live inside the novel folder. */
export const importsDir = (dir: string, side: Side) => join(dir, "imports", side);

/** How a side is named in a sentence. */
export const sideName = (side: Side) => (side === "raw" ? "the raw novel" : "the fan translation");

// The last path segment, whichever separator the browser used (a folder pick sends "folder/1.txt").
const baseName = (name: string) => name.split(/[\\/]/).at(-1) ?? "";

/**
 * Sorts one side's files without touching the disk: base names only, one EPUB
 * or any number of chapter files, other types and hidden files dropped with a
 * reason. Throws a plain sentence for nothing usable, an EPUB mixed with
 * other files, two EPUBs, two files with one name, or too many files.
 */
export function sortUpload(side: Side, files: File[]): SortedUpload {
	if (files.length > MAX_UPLOAD_FILES) {
		throw new Error(
			`That is ${files.length.toLocaleString("en")} files for ${sideName(side)}. Tsuzuki takes at most ${MAX_UPLOAD_FILES.toLocaleString("en")} at once.`,
		);
	}
	const kept: { name: string; file: File }[] = [];
	const dropped: Dropped = [];
	for (const file of files) {
		const name = baseName(file.name);
		const ext = extname(name).toLowerCase();
		// Also catches "", "." and "..", and the "._" copies macOS leaves next to files.
		if (name.startsWith(".")) dropped.push({ sourceRef: name, reason: "a hidden file" });
		else if (ext === ".epub" || CHAPTER_EXTENSIONS.has(ext)) kept.push({ name, file });
		else dropped.push({ sourceRef: name, reason: NOT_A_CHAPTER_FILE });
	}
	if (kept.length === 0) {
		throw new Error(
			`None of the files for ${sideName(side)} can be read. Choose an .epub, or .txt, .md, .html or .htm files.`,
		);
	}
	const epubs = kept.filter(({ name }) => extname(name).toLowerCase() === ".epub");
	if (epubs.length > 1) throw new Error(`Choose only one .epub for ${sideName(side)}.`);
	if (epubs.length === 1 && kept.length > 1) {
		throw new Error(
			`Choose one .epub for ${sideName(side)}, or chapter files (.txt, .md, .html, .htm), not both.`,
		);
	}
	// macOS treats names that differ only in case or Unicode form as one file.
	const seen = new Map<string, string>();
	const twice = new Set<string>();
	for (const { name } of kept) {
		const key = name.normalize("NFC").toLowerCase();
		const earlier = seen.get(key);
		if (earlier !== undefined) twice.add(earlier);
		else seen.set(key, name);
	}
	if (twice.size > 0) {
		const names = [...twice].slice(0, 5).join(", ");
		const more = twice.size > 5 ? ` and ${twice.size - 5} more` : "";
		throw new Error(
			`Some files for ${sideName(side)} have the same name (${names}${more}), probably from different folders. Keep one of each and try again.`,
		);
	}
	const [epub] = epubs;
	return epub
		? { kind: "epub", files: [{ name: "book.epub", file: epub.file }], dropped }
		: { kind: "folder", files: kept, dropped };
}

/**
 * Writes one side's upload to <dir>/imports/<side>.tmp, then swaps it in for
 * <dir>/imports/<side>, so a failed write leaves the earlier upload whole.
 * Returns the path to hand to `importSides` (the folder, or its `book.epub`)
 * and the files that were left out. The caller holds the novel's lock.
 * Refuses when imports/ or imports/<side> is a link that leads out of `dir`.
 */
export async function saveUpload(
	dir: string,
	side: Side,
	files: File[],
): Promise<{ path: string; dropped: Dropped }> {
	const sorted = sortUpload(side, files);
	const final = importsDir(dir, side);
	const temp = `${final}.tmp`;
	const old = `${final}.old`;
	if (!staysInside(dir, final)) {
		throw new Error(
			`The imports folder for ${sideName(side)} leads outside the novel folder. Replace the link with a real folder.`,
		);
	}
	await rm(temp, { recursive: true, force: true });
	await mkdir(temp, { recursive: true });
	for (const { name, file } of sorted.files) await Bun.write(join(temp, name), file);
	await rm(old, { recursive: true, force: true });
	if (existsSync(final)) await rename(final, old);
	await rename(temp, final);
	await rm(old, { recursive: true, force: true });
	return {
		path: sorted.kind === "epub" ? join(final, "book.epub") : final,
		dropped: sorted.dropped,
	};
}
