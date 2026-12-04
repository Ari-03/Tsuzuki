// Every change to a novel that is not a run (DESIGN section 5, "Tasks"):
// import by upload, alignment, the export choice and settings. Each one that
// writes runs inside `RunManager.task`, so it holds the novel's lock, is
// refused while a run or a CLI command is going, and shows as the novel's
// activity. The server functions in ui/src/api/tasks.ts and the upload route
// are thin callers of `tasks()`.

import {
	type AlignOverride,
	alignNovel,
	BudgetReached,
	exportNovel,
	importSides,
	type SideImport,
} from "../../../src/app/index.ts";
import type { Side } from "../../../src/core/types.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { parseConfig } from "../../../src/store/index.ts";
import type { RunChoice } from "../shared/events.ts";
import type { ImportedSide } from "../shared/imports.ts";
import { novelDir } from "./library.ts";
import { manager, type RunManager } from "./runs.ts";
import { runtime } from "./runtime.ts";
import { type Dropped, saveUpload, sideName, sortUpload } from "./uploads.ts";
import { alignmentView } from "./views.ts";

/** What the tasks need: the run manager that holds the locks, where novels live, and the engines. */
export type TaskDeps = {
	runs: RunManager;
	novelDir: (novel: string) => string;
	engines: () => EngineProvider;
};

/** One upload: each side's files (empty when that side is not being replaced) and the EPUB minimum. */
export type UploadInput = { raw: File[]; human: File[]; minChars: number | null };

/** What the alignment page saves. `verify` asks the cheap model about weak pairs and costs money. */
export type AlignInput = { overrides: AlignOverride[]; reset: boolean; verify: boolean };

/**
 * How checking weak pairs went: `stop` when the owner pressed Stop, `budget`
 * when the budget could not cover the next check, `clearance` when a refusal
 * naming minors ended it. The pairing itself is saved in every case.
 */
export type VerifyOutcome =
	| { stoppedBy: "stop" }
	| { stoppedBy: "budget" | "clearance" | null; unverified: number; skipped: number };

/**
 * The editable part of tsuzuki.json. Models are plain text here; the config's
 * own check refuses one that is not in the price table, with its own sentence.
 */
export type Settings = {
	translate: RunChoice;
	cheap: RunChoice;
	fallback: RunChoice | null;
	budgetUsd: number | null;
	concurrency: number;
};

const SIDES = ["raw", "human"] as const satisfies readonly Side[];

// importSides speaks to the terminal ("lower --min-chars") and names a server path;
// the page gets a sentence of its own. Any other error passes through unchanged.
function plainImportError(error: unknown, paths: Partial<Record<Side, string>>): unknown {
	if (!(error instanceof Error) || !error.message.startsWith("No chapters found")) return error;
	const side = SIDES.find((s) => {
		const path = paths[s];
		return path !== undefined && error.message.includes(path);
	});
	const which = side ? sideName(side) : "one side";
	const epub = side !== undefined && paths[side]?.endsWith(".epub") === true;
	return new Error(
		epub
			? `No chapters were found in the EPUB for ${which}. Check the file, or lower the minimum length for EPUB items.`
			: `No chapters were found in the files for ${which}. Check that they are the chapter files.`,
	);
}

/** Builds the tasks over `deps`. Tests pass their own manager and library. */
export function createTasks(deps: TaskDeps) {
	/**
	 * Saves the uploaded files under the novel folder and imports them, raw
	 * first. Files are sorted (and a bad upload refused) before the lock is
	 * taken. Each side's `skipped` lists the files the upload left out, then
	 * what the importer skipped. A side's `first` and `last` are chapter
	 * numbers: the reply carries no title, and the page looks titles up as
	 * they may be shown now (`importTitles`). If the import then fails, the
	 * novel's chapters stay as they were; the next upload replaces the saved files.
	 */
	async function importUploads(novel: string, input: UploadInput): Promise<ImportedSide[]> {
		const given = SIDES.filter((side) => input[side].length > 0);
		if (given.length === 0) {
			throw new Error("Choose files for the raw novel, the fan translation, or both.");
		}
		for (const side of given) sortUpload(side, input[side]);
		return deps.runs.task(novel, "import", async (workspace) => {
			const paths: Partial<Record<Side, string>> = {};
			const dropped = new Map<Side, Dropped>();
			for (const side of given) {
				const saved = await saveUpload(workspace.paths.root, side, input[side]);
				paths[side] = saved.path;
				dropped.set(side, saved.dropped);
			}
			let imported: SideImport[];
			try {
				imported = await importSides(
					workspace,
					paths,
					input.minChars === null ? {} : { minChars: input.minChars },
				);
			} catch (error) {
				throw plainImportError(error, paths);
			}
			return imported.map(({ side, chapters, skipped }) => {
				const numbers = workspace.store.listChapters(side).map((chapter) => chapter.index);
				return {
					side,
					chapters,
					first: numbers[0] ?? null,
					last: numbers.at(-1) ?? null,
					skipped: [...(dropped.get(side) ?? []), ...skipped],
				};
			});
		});
	}

	/**
	 * Pairs the chapters again with the owner's fixes, optionally from scratch
	 * (`reset`) and optionally checking weak pairs with the cheap model. Stop
	 * aborts the checks; the pairing is already saved then, so a stop is not a
	 * failure. Returns the saved alignment as the alignment page shows it.
	 */
	function saveAlignment(novel: string, input: AlignInput) {
		return deps.runs.task(novel, "align", async (workspace, signal) => {
			const { store } = workspace;
			if (store.chapterCount("raw") === 0 || store.chapterCount("human") === 0) {
				throw new Error("Import both the raw novel and the fan translation first.");
			}
			let verify: VerifyOutcome | null = null;
			try {
				const result = await alignNovel(workspace, deps.engines(), { ...input, signal });
				if (input.verify) {
					const { stoppedBy, unverified, skipped } = result;
					verify = {
						stoppedBy:
							stoppedBy === null
								? null
								: stoppedBy instanceof BudgetReached
									? "budget"
									: "clearance",
						unverified,
						skipped,
					};
				}
			} catch (error) {
				if (!signal.aborted) throw error;
				verify = { stoppedBy: "stop" };
			}
			return { alignment: alignmentView(workspace), verify };
		});
	}

	/**
	 * Builds the EPUB with `exportNovel`, as `tsuzuki export` does, under the
	 * novel's lock: an `export` task. So no build can publish an EPUB that a
	 * command withdrew meanwhile, and a changed "fan-translated chapters first"
	 * choice is saved to tsuzuki.json under the same lock. While a run, another
	 * task or a terminal command holds the novel, it is refused with that
	 * holder's sentence; a translate run rebuilds the EPUB itself as it goes.
	 * Throws a plain sentence when nothing is translated yet.
	 */
	async function buildEpub(novel: string, withHuman: boolean): Promise<{ chapters: number }> {
		const result = await deps.runs.task(novel, "export", (workspace) =>
			exportNovel(workspace, { withHuman, epubPath: null }),
		);
		if (result.epubPath === null) {
			throw new Error("Nothing is translated yet, so there is no book to build.");
		}
		return { chapters: result.chapters };
	}

	/**
	 * Saves models, budget and chapters at once to tsuzuki.json. Refused while a
	 * run is going (its budget and chapters at once are changed in the run
	 * panel); a bad value is refused with the config's own sentence and the
	 * file is left as it was. Returns the saved values.
	 */
	function saveSettings(novel: string, settings: Settings) {
		return deps.runs.task(novel, "settings", async (workspace) => {
			workspace.saveConfig(parseConfig({ ...workspace.config, ...settings }));
			const { translate, cheap, fallback, budgetUsd, concurrency } = workspace.config;
			return { translate, cheap, fallback, budgetUsd, concurrency };
		});
	}

	return { importUploads, saveAlignment, buildEpub, saveSettings };
}

/** The tasks of this server process, over its run manager and library. */
export function tasks() {
	return createTasks({
		runs: manager(),
		novelDir: (novel) => novelDir(novel),
		engines: () => runtime().engines(),
	});
}
