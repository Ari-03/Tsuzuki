// Rewrites out/chapters/*.md and builds the EPUB from released text only
// (ADR 0002). The CLI's `export`, the web Build and translate's EPUB rebuilds
// call it; `exportNovel` adds the remembered "fan-translated chapters first"
// choice. Every caller holds the novel's lock, and every write and withdrawal
// of a managed file runs inside `withManagedFiles`, so no build can publish an
// EPUB that `withdrawUnreleased` removed meanwhile. An EPUB is published with a
// manifest of what it holds, and `epubState` is the one read of whether it may
// be served. Every file Tsuzuki publishes is recorded with the hash of its
// bytes, and withdrawal deletes only a recorded file that still matches
// (src/store/managed.ts).

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { readInside } from "../core/fs.ts";
import type { ManagedFile, Store, TranslationInfo, Workspace } from "../core/store.ts";
import type { Chapter, ChapterNotes } from "../core/types.ts";
import { chapterFileName, chapterTitle, type OutputChapter, writeEpub } from "../ingest/index.ts";
import {
	novelPath,
	ownerFileAt,
	ownerFilesSentence,
	refuseLinkedFolder,
	removeManaged,
	withManagedFiles,
	writeStaged,
} from "../store/index.ts";
import { rangeOf } from "../translate/chapters.ts";
import {
	chapterOutput,
	translateStart,
	withdrawEvalRecord,
	writeChapterOutput,
} from "../translate/index.ts";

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
 * One item of text in an EPUB: a machine chapter by its translation row's id,
 * or a fan chapter by the sha256 of its title and text (`fanItemHash`), since
 * the EPUB embeds both. Placeholders hold no text and are no item.
 */
export type EpubItem = { raw: number; row: number } | { human: number; sha256: string };

/**
 * The record of a built EPUB, in `meta.epub_build:<path>`: the sha256 of the
 * file, the choice it was built with, what it holds by kind, and every item of
 * text in it. Written before the file is renamed into place.
 */
export type EpubManifest = {
	sha256: string;
	withHuman: boolean;
	counts: EpubCounts;
	items: EpubItem[];
};

/**
 * Whether an EPUB may be served. `invalid`: its bytes are not the manifest's,
 * an item is no longer released, there is no readable manifest, or the path
 * leads out of the novel folder. `valid` carries the bytes that were checked,
 * so they are what is served; `upToDate` is false when a build now would hold
 * other items, counts or choice.
 */
export type EpubState =
	| { kind: "none" }
	| { kind: "invalid" }
	| { kind: "valid"; upToDate: boolean; name: string; bytes: Uint8Array; manifest: EpubManifest };

/** What `exportBook` built. `epubPath` and `counts` are null when there was nothing to build. */
export type ExportResult = { chapters: number; epubPath: string | null; counts: EpubCounts | null };

/**
 * `rename`: test seam, how the built file is renamed into place (`fs.rename`
 * by default). `preflighted`: called once the build's checks pass and there
 * is something to build, before it writes anything (`exportNovel` saves the
 * choice there).
 */
export type ExportHooks = {
	rename?: (from: string, to: string) => Promise<void>;
	preflighted?: () => void;
};

// One meta row per EPUB path, so `export --epub` elsewhere never vouches for the default file.
const buildKey = (path: string) => `epub_build:${resolve(path)}`;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

// A fan chapter's identity in a manifest: its title and its text, both of which the EPUB
// embeds (U43). `Chapter.sha256` covers the text alone, so a manifest from before this names
// its fan items by another hash and reads as invalid.
const fanItemHash = ({ title, text }: Pick<Chapter, "title" | "text">) =>
	sha256(JSON.stringify([title, text]));

const COUNT_KINDS = ["human", "translated", "flagged", "refused", "blocked", "pending"] as const;

const isCounts = (value: unknown): value is EpubCounts =>
	typeof value === "object" &&
	value !== null &&
	COUNT_KINDS.every((key) => typeof Reflect.get(value, key) === "number");

const isItem = (value: unknown): value is EpubItem => {
	if (typeof value !== "object" || value === null) return false;
	const field = (key: string): unknown => Reflect.get(value, key);
	return (
		(typeof field("raw") === "number" && typeof field("row") === "number") ||
		(typeof field("human") === "number" && typeof field("sha256") === "string")
	);
};

/** The manifest of the EPUB at `path`, or null when there is none or it is from before manifests. */
function readManifest(store: Store, path: string): EpubManifest | null {
	let value: unknown;
	try {
		value = JSON.parse(store.getMeta(buildKey(path)) ?? "");
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const hash: unknown = Reflect.get(value, "sha256");
	const withHuman: unknown = Reflect.get(value, "withHuman");
	const counts: unknown = Reflect.get(value, "counts");
	const items: unknown = Reflect.get(value, "items");
	return typeof hash === "string" &&
		typeof withHuman === "boolean" &&
		isCounts(counts) &&
		Array.isArray(items) &&
		items.every(isItem)
		? { sha256: hash, withHuman, counts, items }
		: null;
}

/** True while `item` is still what the store releases. */
function stillReleased(store: Store, item: EpubItem): boolean {
	if ("raw" in item) {
		const info = store.translationInfo(item.raw, "translate");
		return info?.released === true && info.id === item.row;
	}
	const chapter = store.releasedChapter("human", item.human);
	return chapter !== null && fanItemHash(chapter) === item.sha256;
}

/** One chapter of the book, what it counts as, and the item of text it holds (null for a placeholder). */
export type BookChapter = OutputChapter & { kind: keyof EpubCounts; item: EpubItem | null };

/** The book as a build would hold it now. */
export type BookContents = { chapters: BookChapter[]; counts: EpubCounts; items: EpubItem[] };

// A placeholder names only the chapter's number: a blocked chapter's title is its text too.
// `why` null says the chapter is simply not translated yet.
function placeholder(index: number, kind: keyof EpubCounts, why: string | null): BookChapter {
	return {
		index,
		title: `Chapter ${index}`,
		markdown: `# Chapter ${index}\n\n*Chapter ${index} is not translated${why === null ? " yet" : `: ${why}`}.*`,
		kind,
		item: null,
	};
}

// Why a blocked chapter is not in the book, from its notes (flags only, no text).
function blockedWhy(notes: ChapterNotes | null): string {
	return notes?.contentFlags.checkRefused === true && !notes.contentFlags.minorsInSexualContent
		? "the content check was refused, so it was not sent"
		: "it was blocked because it was flagged for sexual content involving minors";
}

const hasText = (info: TranslationInfo | null) =>
	info !== null && (info.status === "done" || info.status === "flagged");

/**
 * The book a build would hold now, read through the release reads only, or
 * null when no translate row is released (nothing to build). Released `done`
 * and `flagged` rows are chapters; released `refused` rows, raw chapters that
 * are blocked, and chapters with no released row between two exported ones
 * (with `withHuman`, between the end of the fan translation and the last
 * exported one) are placeholders that name only the chapter number, so a gap
 * is never silent. With `withHuman`, released fan chapters come first; a fan
 * chapter of a pair that is not released is a placeholder (blocked when a raw
 * chapter of its pair is blocked, pending while one is not checked yet), and
 * one outside any pair is left out (H7). Read in one `store.snapshot`.
 */
export function bookContents(workspace: Workspace, withHuman: boolean): BookContents | null {
	return workspace.store.snapshot(() => readBook(workspace.store, withHuman));
}

function readBook(store: Store, withHuman: boolean): BookContents | null {
	const infos = store.listTranslations("translate");
	if (!infos.some((info) => info.released)) return null;
	const rawIndexes = new Set(store.listChapters("raw").map((c) => c.index));
	const blocked = (index: number) =>
		rawIndexes.has(index) && store.releasedChapter("raw", index) === null;

	const machine: BookChapter[] = [];
	for (const info of infos) {
		if (blocked(info.rawIndex)) {
			machine.push(
				placeholder(info.rawIndex, "blocked", blockedWhy(store.getNotes(info.rawIndex))),
			);
			continue;
		}
		// A row that is not released is stale: pending until translate runs again.
		const row = info.released ? store.releasedTranslation(info.rawIndex, "translate") : null;
		if (row === null) continue;
		switch (row.status) {
			case "done":
			case "flagged": {
				const title = chapterTitle(row.text, row.rawIndex);
				machine.push({
					index: row.rawIndex,
					title,
					markdown: row.text,
					kind: row.status === "done" ? "translated" : "flagged",
					item: { raw: row.rawIndex, row: row.id },
				});
				break;
			}
			case "refused":
				machine.push(
					placeholder(
						row.rawIndex,
						"refused",
						`the model refused it (${row.refusedBy.join(", ")})`,
					),
				);
				break;
			case "blocked":
				machine.push(
					placeholder(row.rawIndex, "blocked", blockedWhy(store.getNotes(row.rawIndex))),
				);
				break;
		}
	}
	// A chapter with no released row between two exported ones (not checked, stale, or failed)
	// is a gap too. With the fan chapters first, the gaps start where the fan translation ends.
	const alignment = store.getAlignment();
	const start = translateStart(alignment);
	const exported = new Set(machine.map((c) => c.index));
	const last = Math.max(0, ...exported);
	const first = withHuman ? start : Math.min(...exported);
	for (let index = first; index < last; index++) {
		if (exported.has(index) || !rawIndexes.has(index)) continue;
		machine.push(
			blocked(index)
				? placeholder(index, "blocked", blockedWhy(store.getNotes(index)))
				: placeholder(index, "pending", null),
		);
	}
	machine.sort((a, b) => a.index - b.index);

	let chapters = machine;
	if (withHuman) {
		const human = store.listChapters("human").flatMap((info): BookChapter[] => {
			const chapter = store.releasedChapter("human", info.index);
			if (chapter) {
				return [
					{
						index: chapter.index,
						title: chapter.title,
						markdown: `# ${chapter.title}\n\n${chapter.text}`,
						kind: "human",
						item: { human: chapter.index, sha256: fanItemHash(chapter) },
					},
				];
			}
			const pair = alignment.find(
				(g) => g.raw && g.human && g.human.from <= info.index && info.index <= g.human.to,
			)?.raw;
			if (!pair) return [];
			return rangeOf(pair.from, pair.to).some(blocked)
				? [placeholder(info.index, "blocked", "it belongs to a blocked chapter")]
				: [placeholder(info.index, "pending", "its raw chapter is not checked yet")];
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
	const items = chapters.flatMap((c) => (c.item ? [c.item] : []));
	return { chapters, counts, items };
}

/**
 * Writes a markdown file for every released `done` or `flagged` translation
 * (`writeChapterOutput`), runs `withdrawUnreleased`, and builds the EPUB from
 * `bookContents` through a recorded staging file (`writeStaged`, inside
 * `withManagedFiles`). The book is read again inside that turn, so a
 * withdrawal that ran meanwhile is never undone (U64); when nothing is
 * released by then, the build withdraws instead, as below. The file is
 * written, its manifest is saved, and then it is renamed into place and
 * recorded with its hash. Any interleaving of two builds, or a crash between
 * the two steps, leaves a file and a manifest whose hashes differ, which
 * `epubState` reads as invalid.
 * Builds nothing when no translate row is released; the manifests of the
 * target and the default EPUB are cleared first, so withdrawal removes them
 * when Tsuzuki wrote them. Refuses before writing anything when a file of
 * the owner's is at one of its destinations (`refuseOwnerFiles`).
 */
export async function exportBook(
	workspace: Workspace,
	options: ExportOptions,
	hooks: ExportHooks = {},
): Promise<ExportResult> {
	const { store, paths, config } = workspace;
	const epubPath = options.epubPath ?? paths.epub;
	const contents = bookContents(workspace, options.withHuman);
	refuseOwnerFiles(workspace, contents, epubPath);
	// A book with nothing to build is a refusal too: the choice is saved only for one it builds.
	if (contents !== null) hooks.preflighted?.();
	for (const chapter of contents?.chapters ?? []) {
		if (chapter.item !== null && "raw" in chapter.item) {
			await writeChapterOutput(workspace, chapter.index);
		}
	}
	if (contents === null) {
		store.setMeta(buildKey(epubPath), "");
		store.setMeta(buildKey(paths.epub), "");
		await withdrawUnreleased(workspace);
		return { chapters: 0, epubPath: null, counts: null };
	}
	await withdrawUnreleased(workspace);

	const book = { title: config.book.title, author: config.book.author };
	// The book is read again inside the turn that publishes it (U64): a withdrawal that ran
	// after the read above cannot have its text put back.
	const built = await withManagedFiles(workspace, async () => {
		const now = bookContents(workspace, options.withHuman);
		if (now === null) {
			store.setMeta(buildKey(epubPath), "");
			store.setMeta(buildKey(paths.epub), "");
			await withdrawNow(workspace);
			return null;
		}
		await writeStaged(
			workspace,
			epubPath,
			{ kind: "epub", runId: null, rawIndex: null },
			async (temp) => {
				await writeEpub(temp, book, now.chapters);
				const manifest: EpubManifest = {
					sha256: sha256(await readFile(temp)),
					withHuman: options.withHuman,
					counts: now.counts,
					items: now.items,
				};
				store.setMeta(buildKey(epubPath), JSON.stringify(manifest));
			},
			hooks.rename,
		);
		return now;
	});
	if (built === null) return { chapters: 0, epubPath: null, counts: null };
	return { chapters: built.chapters.length, epubPath, counts: built.counts };
}

/**
 * Throws, naming the folder, when a destination lies under a folder inside
 * the novel that is a link (`refuseLinkedFolder`, U74). Throws
 * `ownerFilesSentence` naming every destination of this build that
 * holds a file of the owner's (`ownerFileAt`, U62): a chapter file whose
 * bytes differ from the chapter's released text, or anything at the EPUB
 * path that Tsuzuki did not publish. Checked up front so a refused build
 * writes nothing; `writeStaged` checks each write again inside its turn.
 */
function refuseOwnerFiles(
	workspace: Workspace,
	contents: BookContents | null,
	epubPath: string,
): void {
	if (contents === null) return;
	refuseLinkedFolder(workspace, epubPath);
	const records = workspace.store.managedFiles();
	const blocked: string[] = [];
	for (const chapter of contents.chapters) {
		if (chapter.item === null || !("raw" in chapter.item)) continue;
		const output = chapterOutput(workspace, chapter.index);
		if (output !== null) refuseLinkedFolder(workspace, output.path);
		if (output !== null && ownerFileAt(workspace, output.path, sha256(output.content), records)) {
			blocked.push(output.path);
		}
	}
	if (ownerFileAt(workspace, epubPath, null, records)) blocked.push(epubPath);
	if (blocked.length > 0) throw new Error(ownerFilesSentence(workspace, blocked));
}

/**
 * The one read of a built EPUB (default: the workspace's). Loads the bytes
 * once through `readInside`; the file is valid when they hash to the
 * manifest's sha256 and every item is still released, and up to date when a
 * build with the remembered choice would hold the same items and counts. The
 * manifest, the item checks and the build-now comparison are one
 * `store.snapshot`, so the answer holds for one state of the database (U45).
 */
export function epubState(workspace: Workspace, path = workspace.paths.epub): EpubState {
	const { store, config } = workspace;
	let bytes: Buffer | null;
	try {
		bytes = readInside(workspace.paths.root, path);
	} catch {
		return { kind: "invalid" };
	}
	if (bytes === null) return { kind: "none" };
	const hash = sha256(bytes);
	return store.snapshot((): EpubState => {
		const manifest = readManifest(store, path);
		if (manifest === null || hash !== manifest.sha256) return { kind: "invalid" };
		if (!manifest.items.every((item) => stillReleased(store, item))) return { kind: "invalid" };
		const now = bookContents(workspace, config.export.withHuman);
		const upToDate =
			now !== null &&
			manifest.withHuman === config.export.withHuman &&
			JSON.stringify(now.items) === JSON.stringify(manifest.items) &&
			JSON.stringify(now.counts) === JSON.stringify(manifest.counts);
		return { kind: "valid", upToDate, name: basename(path), bytes, manifest };
	});
}

/**
 * Removes every file Tsuzuki wrote that the owner can open directly and that
 * holds text no longer released (U38). It deletes only files recorded in
 * `managed_files` that still hold the bytes Tsuzuki published there
 * (`removeManaged`: one regular file at a time, never through a link), so a
 * file the owner put in the novel folder or in place of one of Tsuzuki's, or
 * one recorded before schema 7, is never touched, and an uploaded file is
 * kept. It runs inside `withManagedFiles`, so no writer publishes while it
 * decides (U64). Removed: a chapter file
 * without a released `done` or `flagged` row or under an old name, an EPUB
 * (at any path a build wrote, an old title's included) whose `epubState` is
 * not `valid`, the copies of an eval run (`report-<runId>.md` and its side
 * files) whose record is not current, a side file whose group is not released
 * now, and a staging file a crash left. A record that is not current is
 * rewritten down to its numbers (`withdrawEvalRecord`), which the page still
 * shows. Checked file by file, so a chapter a running translate just saved
 * keeps its file. A failure does not stop the rest; it throws once at the
 * end, naming each file left. Call it under the novel's lock: `driveStep` runs
 * it at the end of every run, `importSides` and `alignNovel` at their end,
 * `exportBook` in every build.
 */
export function withdrawUnreleased(workspace: Workspace): Promise<void> {
	return withManagedFiles(workspace, () => withdrawNow(workspace));
}

// `withdrawUnreleased`'s walk, inside its turn.
async function withdrawNow(workspace: Workspace): Promise<void> {
	const { store, paths } = workspace;
	const files = store.managedFiles();
	const failures: string[] = [];
	const attempt = async <T>(work: () => Promise<T>): Promise<T | null> => {
		try {
			return await work();
		} catch (error) {
			failures.push(error instanceof Error ? error.message : String(error));
			return null;
		}
	};

	const currentRuns = new Set<number>();
	for (const file of files) {
		if (file.kind !== "eval-record" || file.runId === null) continue;
		if (await attempt(() => withdrawEvalRecord(workspace, file))) currentRuns.add(file.runId);
	}

	const rawCount = store.chapterCount("raw");
	const alignment = store.getAlignment();
	// A side file is named by its group's first raw chapter, and quotes the whole group.
	const groupReleased = (rawFrom: number) =>
		alignment.some(
			({ raw, human }) =>
				raw?.from === rawFrom &&
				human !== null &&
				rangeOf(raw.from, raw.to).every((i) => store.releasedChapter("raw", i) !== null) &&
				rangeOf(human.from, human.to).every((i) => store.releasedChapter("human", i) !== null),
		);
	const keep = (file: ManagedFile): boolean => {
		const current = file.runId !== null && currentRuns.has(file.runId);
		switch (file.kind) {
			// The owner's imported source: replaced only by the next upload (ui/src/server/uploads.ts).
			case "upload":
				return true;
			case "chapter": {
				if (file.rawIndex === null) return false;
				const name = join(paths.chaptersDir, chapterFileName(file.rawIndex, rawCount));
				const info = store.translationInfo(file.rawIndex, "translate");
				return (
					file.path === novelPath(paths.root, name) && hasText(info) && info?.released === true
				);
			}
			case "epub":
				return epubState(workspace, resolve(paths.root, file.path)).kind === "valid";
			case "eval-record":
				return true;
			case "eval-report":
				return current;
			case "eval-side":
				return current && file.rawIndex !== null && groupReleased(file.rawIndex);
			case "staging":
				return false;
		}
	};
	for (const file of files) {
		if (!keep(file)) await attempt(() => removeManaged(workspace, file));
	}
	if (failures.length > 0) {
		throw new Error(`Some files could not be withdrawn: ${failures.join(" ")}`);
	}
}

/** Options of `exportNovel`. `withHuman` null keeps the choice tsuzuki.json last saved. */
export type ExportNovelOptions = { withHuman: boolean | null; epubPath: string | null };

/**
 * Runs `exportBook` with the `withHuman` choice (null: the one tsuzuki.json
 * last saved), and saves a changed choice to tsuzuki.json once the build's
 * checks pass, so a refused export leaves it as it was. Saving writes
 * tsuzuki.json, so a caller passing a choice holds the lock.
 */
export async function exportNovel(
	workspace: Workspace,
	options: ExportNovelOptions,
): Promise<ExportResult> {
	const { config } = workspace;
	const withHuman = options.withHuman ?? config.export.withHuman;
	return exportBook(
		workspace,
		{ withHuman, epubPath: options.epubPath },
		{
			preflighted: () => {
				if (withHuman !== config.export.withHuman) {
					workspace.saveConfig({ ...workspace.config, export: { withHuman } });
				}
			},
		},
	);
}
