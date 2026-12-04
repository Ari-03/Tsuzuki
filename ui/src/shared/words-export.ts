// The export page's sentences (DESIGN section 9, "Export"). Plain functions of
// the page's data, so the page itself builds no sentence. Browser-safe: no imports
// beyond words.ts.

import { count, plural } from "./words.ts";

/** A file size the way Finder shows it: "4.1 MB", "312 KB", "900 bytes". */
export function fileSize(bytes: number): string {
	if (bytes < 1000) return plural(bytes, "byte");
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1000;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit += 1;
	}
	return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * When the EPUB was built, by the browser's clock `now`: "built 2 minutes
 * ago", or a date and time in the browser's time zone after a day. The page
 * calls it only in the browser, since the server's time zone may differ.
 */
export function builtText(builtAt: number, now: number): string {
	const minutes = Math.floor((now - builtAt) / 60_000);
	if (minutes < 1) return "built just now";
	if (minutes < 60) return `built ${plural(minutes, "minute")} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `built ${plural(hours, "hour")} ago`;
	const at = new Date(builtAt);
	return `built on ${at.getDate()} ${MONTHS[at.getMonth()]} at ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** What a built EPUB holds, as its build counted it (`EpubCounts` in src/app/export.ts). */
export type ExportCounts = {
	human: number;
	translated: number;
	flagged: number;
	refused: number;
	blocked: number;
	pending: number;
};

/** One line of "what is in the book": a label and its number. */
export type ContentLine = { label: string; value: string };

/**
 * What the EPUB holds, line by line. `withHuman` is the choice the book is
 * built with. Lines with nothing in them are left out, except translated.
 */
export function contentLines(counts: ExportCounts, withHuman: boolean): ContentLine[] {
	const lines: ContentLine[] = [];
	if (withHuman && counts.human > 0) {
		lines.push({ label: "Fan-translated chapters, first", value: count(counts.human) });
	}
	lines.push({ label: "Translated by Tsuzuki", value: count(counts.translated) });
	if (counts.flagged > 0) {
		lines.push({
			label: "Flagged by the checks, included as they are",
			value: count(counts.flagged),
		});
	}
	if (counts.refused > 0) {
		lines.push({
			label: "Placeholders for chapters a provider declined",
			value: count(counts.refused),
		});
	}
	if (counts.blocked > 0) {
		lines.push({ label: "Placeholders for blocked chapters", value: count(counts.blocked) });
	}
	if (counts.pending > 0) {
		lines.push({
			label: "Placeholders for chapters not translated yet",
			value: count(counts.pending),
		});
	}
	return lines;
}

/** Shown instead of the Build button's action before anything is translated. */
export const NOTHING_TO_BUILD = "Nothing is translated yet, so there is no book to build.";

/** The empty state of the book plate. */
export const NO_EPUB_YET =
	"No EPUB yet. Build it to get a file you can open in Apple Books or any e-reader app.";

/** Under the "fan-translated chapters first" choice. */
export const WITH_HUMAN_HINT =
	"The book then starts with the fan translation and goes on with Tsuzuki's chapters where it ends. Without it, the book holds only Tsuzuki's chapters. Your choice is remembered for later builds.";

/**
 * Why Build waits. A build takes the novel's lock, as `tsuzuki export` does,
 * and a run or another change in this window holds it; a translate run builds
 * the EPUB again by itself as it goes.
 */
export const buildWaitsText = (run: boolean) =>
	run
		? "A run is going, so the EPUB can be built once it ends. A translate run builds it again by itself as it goes."
		: "Tsuzuki is busy with another change to this novel, so the EPUB can be built once that is done.";

/** After chapters were saved since the last build. */
export const STALE_EPUB =
	"Chapters were saved after this EPUB was built. Build it again to include them.";

/**
 * The EPUB is invalid: its bytes are not the ones its manifest recorded (two
 * builds overlapped, or the file was changed), or it holds a chapter that may
 * not be shown now. Download is withheld until it is built again.
 */
export const epubInvalidText =
	"This EPUB is not the file its last build recorded, or it holds something that may not be shown now. Build it again to download it.";

/** The note after a build in this page. */
export const builtNote = (chapters: number) =>
	`Built. The EPUB has ${plural(chapters, "chapter")}.`;

/** The note after "Copy path". */
export const COPIED = "Copied.";

/** When the browser does not allow copying. */
export const COPY_FAILED = "This browser did not allow copying. Select the path and copy it.";

/** Under the path, so the owner knows what the file is for. */
export const PATH_HINT =
	"This is where the file is on your Mac. Download saves a copy wherever you choose.";

/** The heading of the Markdown chapters beside the EPUB (Fable 1). */
export const MARKDOWN_TITLE = "Markdown chapters";

/** How many Markdown chapter files there are, and what writes them. */
export const markdownText = (files: number) =>
	files === 0
		? "No chapter files yet. Each build and each translate run writes one Markdown file per translated chapter into this folder."
		: `${plural(files, "chapter file")}, one Markdown file per chapter, in this folder on your Mac. Each build and each translate run writes them again.`;
