// Files uploaded from the import page (DESIGN section 8). The browser never
// names a path on disk: every file is reduced to its base name, only chapter
// file types are kept, and the server writes only under
// <novel>/imports/<side>/, which the existing importer then reads. Each file
// is recorded as a managed `upload` (src/store/managed.ts), so a new upload
// deletes or writes over only files an earlier one saved and that still hold
// what it saved, never one the owner put there or in their place.

import { type Dirent, readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { staysInside } from "../../../src/core/fs.ts";
import type { Workspace } from "../../../src/core/store.ts";
import type { ImportResult, Side } from "../../../src/core/types.ts";
import {
	isManaged,
	novelPath,
	removeManaged,
	withManagedFiles,
	writeStaged,
} from "../../../src/store/index.ts";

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

// macOS treats names that differ only in case or Unicode form as one file.
const sameFileKey = (name: string) => name.normalize("NFC").toLowerCase();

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
	const seen = new Map<string, string>();
	const twice = new Set<string>();
	for (const { name } of kept) {
		const key = sameFileKey(name);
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

// The entries of `folder`, or none when it does not exist yet.
function entriesOf(folder: string): Dirent[] {
	try {
		return readdirSync(folder, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}

/**
 * Saves one side's upload in <novel>/imports/<side>/ and returns the path to
 * hand to `importSides` (the folder, or its `book.epub`) and the files that
 * were left out. Each file is written atomically and recorded as a managed
 * `upload`; then the files an earlier upload of this side recorded and this
 * one does not replace are deleted (`removeManaged`), and nothing else. A
 * file the owner put in the folder, or in place of an uploaded one (it no
 * longer matches its record, `isManaged`), is never written over or deleted:
 * the upload is refused, with the names, when such a file has the name of an
 * uploaded one, or when the upload is chapter files and the owner's file is
 * one the importer would read with them. A write that fails partway leaves
 * the files written so far beside the earlier upload's; the import does not
 * run, and the next upload replaces both. The caller holds the novel's lock;
 * the files are written inside `withManagedFiles`. Refuses when imports/ or
 * imports/<side> is a link that leads out of the novel.
 */
export async function saveUpload(
	workspace: Workspace,
	side: Side,
	files: File[],
): Promise<{ path: string; dropped: Dropped }> {
	const sorted = sortUpload(side, files);
	const { store, paths } = workspace;
	const final = importsDir(paths.root, side);
	const folder = staysInside(paths.root, final) ? novelPath(paths.root, final) : null;
	if (folder === null) {
		throw new Error(
			`The imports folder for ${sideName(side)} leads outside the novel folder. Replace the link with a real folder.`,
		);
	}
	await withManagedFiles(workspace, async () => {
		const earlier = store
			.managedFiles()
			.filter((file) => file.kind === "upload" && dirname(file.path) === folder);
		// An earlier upload's name whose file the owner has replaced since is the owner's.
		const ours = new Set(
			earlier
				.filter((file) => isManaged(workspace, file))
				.map((file) => sameFileKey(basename(file.path))),
		);
		const names = new Map(sorted.files.map(({ name }) => [sameFileKey(name), name]));
		const readWithUpload = (entry: Dirent) =>
			sorted.kind === "folder" &&
			entry.isFile() &&
			CHAPTER_EXTENSIONS.has(extname(entry.name).toLowerCase());
		const owners = entriesOf(final)
			.filter((entry) => !ours.has(sameFileKey(entry.name)))
			.filter((entry) => names.has(sameFileKey(entry.name)) || readWithUpload(entry))
			.map((entry) => entry.name)
			.sort();
		if (owners.length > 0) {
			const listed = owners.slice(0, 5).join(", ");
			const more = owners.length > 5 ? ` and ${owners.length - 5} more` : "";
			throw new Error(
				`The imports/${side} folder in the novel folder holds files Tsuzuki did not save there (${listed}${more}). Move them out of that folder, then upload again.`,
			);
		}
		for (const { name, file } of sorted.files) {
			await writeStaged(
				workspace,
				join(final, name),
				{ kind: "upload", runId: null, rawIndex: null },
				async (temp) => {
					await Bun.write(temp, file);
				},
			);
		}
		for (const file of earlier) {
			const name = basename(file.path);
			const replacedBy = names.get(sameFileKey(name));
			// The same file under a new spelling of its name keeps its bytes; only the old record goes.
			if (replacedBy === undefined) await removeManaged(workspace, file);
			else if (replacedBy !== name) store.forgetFile(file.path);
		}
	});
	return {
		path: sorted.kind === "epub" ? join(final, "book.epub") : final,
		dropped: sorted.dropped,
	};
}
