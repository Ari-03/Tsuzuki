// What init, import and align do without a terminal: create a novel folder,
// load chapters into it, and pair raw with fan-translated chapters. The CLI
// commands and the web UI both call these; the caller holds the novel's lock.
// Import and align end with `withdrawUnreleased`, since a changed chapter or
// pairing can set text aside, so every caller removes its files the same way.

import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Workspace, WorkspacePaths } from "../core/store.ts";
import {
	DEFAULT_CONFIG,
	type ImportResult,
	type NovelConfig,
	type Side,
	type SourceLang,
} from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { importPath } from "../ingest/index.ts";
import { type AlignOverride, align, budgetGuard } from "../knowledge/index.ts";
import { initWorkspace, workspacePaths } from "../store/index.ts";
import { workspaceEngines } from "./engines.ts";
import { withdrawUnreleased } from "./export.ts";

/** The source languages a novel can have. */
export const SOURCE_LANGS = ["zh", "ko", "ja"] as const satisfies readonly SourceLang[];

/** Narrows text (a flag, a form field) to a source language. */
export const isSourceLang = (value: string): value is SourceLang =>
	SOURCE_LANGS.some((lang) => lang === value);

/**
 * The model blocks a new novel gets per provider. Claude is the defaults; each falls back to
 * the other provider's translate model, which is skipped while that provider is not set up.
 */
export const PROVIDERS = {
	claude: {
		translate: DEFAULT_CONFIG.translate,
		cheap: DEFAULT_CONFIG.cheap,
		fallback: DEFAULT_CONFIG.fallback,
	},
	openai: {
		translate: {
			engine: "openai-api",
			model: "gpt-6.2-sol",
			effort: "medium",
			thinking: "adaptive",
		},
		cheap: { engine: "openai-api", model: "gpt-6-luna", effort: "low", thinking: "off" },
		fallback: DEFAULT_CONFIG.translate,
	},
} as const satisfies Record<string, Pick<NovelConfig, "translate" | "cheap" | "fallback">>;

/** A key of `PROVIDERS`. */
export type NovelProvider = keyof typeof PROVIDERS;

/** Narrows text (a flag, a form field) to a provider. */
export const isNovelProvider = (value: string): value is NovelProvider =>
	Object.hasOwn(PROVIDERS, value);

/** What a new novel needs. A null title uses the folder name. */
export type NewNovel = {
	title: string | null;
	author: string | null;
	lang: SourceLang;
	provider: NovelProvider;
};

/**
 * Creates the novel folder `dir` with a tsuzuki.json holding every setting and the
 * provider's model blocks. Refuses a folder that already has a tsuzuki.json.
 */
export function createNovel(dir: string, novel: NewNovel): WorkspacePaths {
	if (existsSync(workspacePaths(dir).config)) {
		throw new Error(
			`${resolve(dir)} already has a tsuzuki.json. Use it with -C, or pick another folder.`,
		);
	}
	const workspace = initWorkspace(
		dir,
		{ title: novel.title ?? basename(resolve(dir)), author: novel.author, sourceLang: novel.lang },
		PROVIDERS[novel.provider],
	);
	const { paths } = workspace;
	workspace.close();
	return paths;
}

/**
 * What one side's import loaded: chapter count, first and last titles, and
 * what was skipped. A title is null when that chapter is not released
 * (`releasedChapter`): a blocked raw chapter, or a fan chapter whose pair is
 * not checked yet, which on a first import is every one (H7).
 */
export type SideImport = {
	side: Side;
	path: string;
	chapters: number;
	first: string | null;
	last: string | null;
	skipped: ImportResult["skipped"];
};

const SIDES = ["raw", "human"] as const satisfies readonly Side[];

/**
 * Reads each given side from an EPUB or a folder and replaces that side's chapters, raw first.
 * Every side is read before any is replaced, so a side with no chapters (which throws a plain
 * sentence) leaves the novel as it was. Ends with `withdrawUnreleased`, success or not (U38).
 */
export async function importSides(
	workspace: Workspace,
	sides: Partial<Record<Side, string>>,
	options: { minChars?: number } = {},
): Promise<SideImport[]> {
	try {
		return await replaceSides(workspace, sides, options);
	} finally {
		await withdrawUnreleased(workspace);
	}
}

async function replaceSides(
	workspace: Workspace,
	sides: Partial<Record<Side, string>>,
	options: { minChars?: number },
): Promise<SideImport[]> {
	const loaded: { side: Side; path: string; result: ImportResult }[] = [];
	for (const side of SIDES) {
		const path = sides[side];
		if (path === undefined) continue;
		const result = await importPath(path, side, options);
		if (result.chapters.length === 0) {
			throw new Error(`No chapters found in ${path}. Check the path, or lower --min-chars.`);
		}
		loaded.push({ side, path, result });
	}
	const { store } = workspace;
	for (const { side, result } of loaded) store.replaceChapters(side, result.chapters);
	// Titles are read back only once every side is in, so a fan chapter's pair is settled.
	const titleOf = (side: Side, index: number | undefined) =>
		index === undefined ? null : (store.releasedChapter(side, index)?.title ?? null);
	return loaded.map(({ side, path, result }) => ({
		side,
		path,
		chapters: result.chapters.length,
		first: titleOf(side, result.chapters[0]?.index),
		last: titleOf(side, result.chapters.at(-1)?.index),
		skipped: result.skipped,
	}));
}

/** Options of `alignNovel`. `verify` asks the cheap model about weak groups and costs money. */
export type AlignNovelOptions = {
	overrides: AlignOverride[];
	reset: boolean;
	verify: boolean;
	/** Stops verifying; the alignment is still saved. */
	signal?: AbortSignal;
};

/** What `alignNovel` returns: the saved groups, the weak ones, and how verifying went. */
export type AlignResult = Awaited<ReturnType<typeof align>>;

/**
 * Pairs raw and fan-translated chapters and saves the alignment. With `verify`, a run row is
 * opened and closed around the checks, and the cheap model is reached only through the novel's
 * gated provider behind the budget guard. Throws a plain sentence when a side is not imported.
 * Ends with `withdrawUnreleased`, success or not: a new pairing, or a chapter verify flagged,
 * can set text aside (U38).
 */
export async function alignNovel(
	workspace: Workspace,
	engines: EngineProvider,
	options: AlignNovelOptions,
): Promise<AlignResult> {
	const { store } = workspace;
	if (store.chapterCount("raw") === 0 || store.chapterCount("human") === 0) {
		throw new Error(
			"Both sides must be imported first. Run `tsuzuki import --raw <path> --human <path>`.",
		);
	}
	const runId = options.verify ? store.startRun("align") : null;
	try {
		const result = await align(workspace, {
			overrides: options.overrides,
			reset: options.reset,
			verify:
				runId === null
					? null
					: {
							engines: budgetGuard(
								workspaceEngines(engines, workspace),
								store,
								() => workspace.config.budgetUsd,
							),
							runId,
							signal: options.signal ?? new AbortController().signal,
						},
		});
		if (runId !== null) store.endRun(runId, "finished");
		return result;
	} catch (error) {
		if (runId !== null) store.endRun(runId, "error");
		throw error;
	} finally {
		await withdrawUnreleased(workspace);
	}
}
