// The import page's sentences (DESIGN sections 8 and 9), as plain functions of
// the data, so the page builds none itself. Types only from the server side,
// so this file is safe in the browser.

import type { Side } from "../../../src/core/types.ts";
import type { ImportedSide } from "./imports.ts";
import { count, plural } from "./words.ts";

/** The heading of each side's drop zone. */
export const SIDE_TITLES: Record<Side, string> = {
	raw: "Raw novel",
	human: "Fan translation",
};

/** The file types the importer reads, for the file picker's `accept`. */
export const ACCEPTED_TYPES = ".epub,.txt,.md,.html,.htm";

/** The EPUB minimum the importer uses when the field is left empty. */
export const DEFAULT_MIN_CHARS = 200;

/** A file size the way Finder shows it: "812 KB", "8.2 MB". */
export function sizeText(bytes: number): string {
	if (bytes < 1000) return `${bytes} bytes`;
	if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
	if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
	return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

/** What a drop zone holds: "raw.epub, 8.2 MB" for one file, "118 files, 3.1 MB" for many. */
export function selectionText(files: { name: string; size: number }[]): string {
	const bytes = files.reduce((sum, file) => sum + file.size, 0);
	const [only] = files;
	return files.length === 1 && only
		? `${only.name}, ${sizeText(bytes)}`
		: `${plural(files.length, "file")}, ${sizeText(bytes)}`;
}

/** Under a drop zone: how many chapters that side has now. */
export function importedText(side: Side, chapters: number): string {
	if (chapters === 0) return "Nothing imported yet.";
	return side === "raw"
		? `Now imported: ${plural(chapters, "raw chapter")}.`
		: `Now imported: ${plural(chapters, "fan-translated chapter")}.`;
}

/**
 * One side of a finished import: the count and the first and last chapters.
 * `titleOf` gives a chapter's title as it may be shown now, or null for one
 * that may not (blocked, not checked yet, or withdrawn since), which is named
 * by its number. Without `titleOf` (titles not looked up yet) only the count is given.
 */
export function importResultText(
	result: ImportedSide,
	titleOf: ((index: number) => string | null) | null,
): string {
	const what =
		result.side === "raw"
			? plural(result.chapters, "raw chapter")
			: plural(result.chapters, "fan-translated chapter");
	if (titleOf === null || result.first === null || result.last === null) return `Imported ${what}.`;
	const name = (index: number) => {
		const title = titleOf(index);
		return title === null ? `chapter ${index}` : `“${title}”`;
	};
	if (result.chapters === 1) return `Imported ${what}: ${name(result.first)}.`;
	return `Imported ${what}, from ${name(result.first)} to ${name(result.last)}.`;
}

/** The heading over a side's skipped files: "2 files were left out". */
export function skippedText(skipped: number): string {
	return `${plural(skipped, "item")} ${skipped === 1 ? "was" : "were"} left out:`;
}

/** Why Import cannot be pressed right now, or null when it can. */
export function importBlockedText(state: {
	chosen: number;
	busy: boolean;
	busyElsewhere: boolean;
}): string | null {
	if (state.busyElsewhere) return "Importing has to wait until the other command is done.";
	if (state.busy) return "Importing has to wait until the work above is done.";
	if (state.chosen === 0) return "Choose files for one side or both first.";
	return null;
}

/**
 * Reads the EPUB minimum field: a whole number of characters, or null for the
 * importer's default. Returns an error sentence for anything else.
 */
export function parseMinChars(text: string): { minChars: number | null } | { error: string } {
	const trimmed = text.trim();
	if (trimmed === "") return { minChars: null };
	return /^\d{1,7}$/.test(trimmed)
		? { minChars: Number(trimmed) }
		: { error: "Enter a whole number of characters, like 200." };
}

/** What to do after an import, by the chapter counts of both sides. */
export function nextAfterImport(chapters: { raw: number; human: number }): string {
	if (chapters.raw === 0) return "Next, import the raw novel.";
	if (chapters.human === 0) return "Next, import the fan translation.";
	return "Both sides are in. Next, pair the raw chapters with the fan-translated ones.";
}

/** The page's note on what importing does to the rest of the novel. */
export const REIMPORT_NOTE =
	"Importing a side replaces it. If its chapters change, the pairing is cleared and what Tsuzuki learned has to be rebuilt; the Pipeline page will say so. Your own files are only read, never changed.";

/** The hint under the EPUB minimum field. */
export const MIN_CHARS_HINT = `Parts of an EPUB shorter than this are skipped, such as a cover or a table of contents. Leave it empty for ${count(DEFAULT_MIN_CHARS)}.`;
