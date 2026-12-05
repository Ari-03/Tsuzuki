// Read models for the novel pages other than the chapter table and reader.
// Each is a plain function of an open workspace (or a novel id), so it is
// tested without a browser. They read only: no lock, no store write, no engine
// call. A view that puts clearance state next to text, a title or a count of
// released rows reads the store inside one `store.snapshot` (U45). A view that
// reads the learned files reads them before that snapshot (`withLearnedRead`,
// U55), so the bundle's stamp check sees the live database.

import { readdirSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
	ENGINE_SETUP,
	type EpubState,
	engineReport,
	epubState,
	evalStampPath,
	FAKE_ENGINE_META_KEY,
	holdoutRawIndexes,
	type LockStatus,
	lockStatus,
	noEngineSentence,
	notesCurrent,
	novelRevision,
	prepassFrom,
	releasedEvalRun,
	releasedLearned,
	requireEngine,
	statusReport,
	translateStart,
	WEAK_CONFIDENCE,
	withLearnedRead,
} from "../../../src/app/index.ts";
import { staysInside } from "../../../src/core/fs.ts";
import { isModelId, PRICES, PRICES_AS_OF } from "../../../src/core/pricing.ts";
import type { RunRecord, Workspace } from "../../../src/core/store.ts";
import {
	type ChapterNotes,
	isClean,
	type ModelChoice,
	type Purpose,
	type Side,
} from "../../../src/core/types.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { NEEDS_UPGRADE, openWorkspace } from "../../../src/store/index.ts";
import { epubInvalidText } from "../shared/words-export.ts";
import { entryVersion } from "./glossary.ts";
import { novelDir } from "./library.ts";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A novel as the library lists it, or the reason its folder cannot be read. */
export type NovelSummary =
	| {
			id: string;
			error: null;
			title: string;
			sourceLang: string;
			chapters: { raw: number; human: number };
			/** Raw chapters after the fan translation, and how many of them have a machine translation. */
			translate: { translated: number; total: number };
			spend: { totalUsd: number; hasEstimate: boolean; budgetUsd: number | null };
			/** The command holding the novel's lock, when a live process holds it. */
			lock: LockStatus | null;
	  }
	| { id: string; error: string };

/**
 * The library card of an open novel. `translated` counts released `done` and
 * `flagged` rows only: a row saved before the clearance last changed is set
 * aside until translate runs again (U49).
 */
export function workspaceSummary(id: string, workspace: Workspace): NovelSummary {
	const { store, config } = workspace;
	return store.snapshot(() => {
		const rawCount = store.chapterCount("raw");
		const start = translateStart(store.getAlignment());
		const translated = store
			.listTranslations("translate")
			.filter(
				(t) => t.released && t.rawIndex >= start && (t.status === "done" || t.status === "flagged"),
			).length;
		const lock = lockStatus(workspace.paths.root);
		return {
			id,
			error: null,
			title: config.book.title,
			sourceLang: config.book.sourceLang,
			chapters: { raw: rawCount, human: store.chapterCount("human") },
			translate: { translated, total: Math.max(0, rawCount - start + 1) },
			spend: {
				totalUsd: store.totalSpendUsd(),
				hasEstimate: store.spendByPurpose().some((r) => r.hasEstimate),
				budgetUsd: config.budgetUsd,
			},
			lock: lock?.alive ? lock : null,
		};
	});
}

/**
 * The library card of novel `id`. A folder whose tsuzuki.json (or database)
 * cannot be read comes back as `{ error }`, a sentence with the reason, so it
 * is shown, not hidden. A novel an older Tsuzuki last used says only how to
 * upgrade it (`NEEDS_UPGRADE`).
 */
export function novelSummary(id: string, root?: string): NovelSummary {
	let workspace: Workspace;
	try {
		workspace = openWorkspace(novelDir(id, root));
	} catch (error) {
		const reason = errorText(error);
		return {
			id,
			error: reason === NEEDS_UPGRADE ? reason : `This folder's settings cannot be read: ${reason}`,
		};
	}
	try {
		return workspaceSummary(id, workspace);
	} catch (error) {
		return { id, error: errorText(error) };
	} finally {
		workspace.close();
	}
}

/** The seven pipeline steps, in order. */
export const STEP_IDS = [
	"import",
	"align",
	"learn",
	"prepass",
	"eval",
	"translate",
	"export",
] as const;

/** One pipeline step's name. */
export type StepId = (typeof STEP_IDS)[number];

/**
 * Where a step stands. `next` is the one thing to do now; `waiting` means an
 * earlier step is missing; `stale` means its output is out of date (it can
 * still be the pipeline's `next`); `optional` is an eval that was skipped
 * once translation began.
 */
export type StepState = "done" | "next" | "waiting" | "stale" | "optional";

/** One row of the pipeline page. */
export type PipelineStep = {
	id: StepId;
	state: StepState;
	/** One line: what the step has produced, or what is missing. */
	summary: string;
	/** The step's engine is not set up: what to do, as a sentence. Null when it can run. */
	engineProblem: string | null;
};

// A step before the walk decides between next, waiting and stale.
type StepFacts<N> = {
	done: boolean;
	stale?: boolean;
	/** Optional steps are skipped by the walk for `next`. */
	optional?: boolean;
	summary: string;
	engineProblem?: string | null;
	numbers: N;
};

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

// The requireEngine sentence for the first unavailable choice, or null.
function engineProblem(
	engines: EngineProvider,
	choices: [ModelChoice, "translate" | "cheap"][],
): string | null {
	for (const [choice, block] of choices) {
		try {
			requireEngine(engines, choice, block);
		} catch (error) {
			return errorText(error);
		}
	}
	return null;
}

// Why a translating step cannot run: null while the translate choice or its fallback can be
// used, as the plan routes chapters to whichever is usable (U69); otherwise the plan's sentence.
function routeProblem(engines: EngineProvider, choices: ModelChoice[]): string | null {
	return choices.some((choice) => engines(choice.engine).kind === "ready")
		? null
		: noEngineSentence(engines, choices);
}

// Notes the prepass would not ask for again: current, or not clean (a block is final).
const settled = (notes: ChapterNotes, generation: number) =>
	notesCurrent(notes, generation) || !isClean(notes);

// Run records that have a published eval report (eval/report-<runId>.json), newest first.
// Only the file's presence is looked at; `releasedEvalRun` reads it when the report is opened.
function evalRuns(workspace: Workspace): RunRecord[] {
	const { root, evalDir } = workspace.paths;
	return workspace.store
		.listRuns()
		.filter((run) => {
			const path = evalStampPath(evalDir, run.id);
			return (
				statSync(path, { throwIfNoEntry: false })?.isFile() === true && staysInside(root, path)
			);
		})
		.reverse();
}

// The EPUB file's facts, or null before the first export. Only its size and time are looked at here.
function epubFile(workspace: Workspace) {
	const path = workspace.paths.epub;
	const stats = statSync(path, { throwIfNoEntry: false });
	if (!stats?.isFile() || !staysInside(workspace.paths.root, path)) return null;
	return { name: basename(path), path, bytes: stats.size, builtAt: stats.mtimeMs };
}

// A chapter file's name, as `chapterFileName` writes it: the raw chapter's number, zero-padded.
const CHAPTER_FILE = /^\d+\.md$/;

// The Markdown chapter folder (out/chapters) and how many chapter files are in it. Every
// build and every translate run writes them; a withdrawn chapter's file is gone.
function markdownFiles(workspace: Workspace) {
	const { root, chaptersDir: path } = workspace.paths;
	if (!statSync(path, { throwIfNoEntry: false })?.isDirectory() || !staysInside(root, path)) {
		return { path, files: 0 };
	}
	const files = readdirSync(path, { withFileTypes: true }).filter(
		(entry) => entry.isFile() && CHAPTER_FILE.test(entry.name),
	).length;
	return { path, files };
}

/**
 * Whether the EPUB may be offered as it is (`epubState`, ADR 0002): `current`;
 * `invalid` when its bytes or an item in it are no longer vouched for (a
 * chapter blocked or withdrawn since, a raise, a swapped file, two builds
 * that overlapped), so it is not served until it is built again; `older` when
 * it is valid but a build now would hold something else.
 */
export type EpubCurrency = "current" | "invalid" | "older";

// The currency of the EPUB in `state`, or null when there is no file.
function currencyOf(state: EpubState): EpubCurrency | null {
	if (state.kind === "none") return null;
	if (state.kind === "invalid") return "invalid";
	return state.upToDate ? "current" : "older";
}

/**
 * The pipeline page: each step's state and summary by DESIGN section 9, the
 * one step to do `next` (null when everything is done), why what was learned
 * is out of date, the last run (`didNotFinish` when it has no outcome and no
 * live process holds the novel), the spend and whether the fake engine was used here.
 */
export function pipelineView(workspace: Workspace, engines: EngineProvider) {
	const learned = withLearnedRead(workspace);
	return learned.store.snapshot(() => pipelineOf(learned, engines));
}

// `pipelineView`'s body, run inside its snapshot.
function pipelineOf(workspace: Workspace, engines: EngineProvider) {
	const { store, config } = workspace;
	const status = statusReport(workspace, engines);
	const { raw, human } = status.chapters;
	const alignment = store.getAlignment();
	const generation = store.clearance();
	const bundle = workspace.loadLearned();
	const runs = store.listRuns();

	const importStep: StepFacts<{ raw: number; human: number }> = {
		done: raw > 0 && human > 0,
		summary:
			raw === 0
				? "Import the raw novel."
				: human === 0
					? "Import the fan translation."
					: `${plural(raw, "raw chapter")} · ${plural(human, "fan-translated chapter")}`,
		numbers: { raw, human },
	};

	const paired = alignment.filter((g) => g.raw !== null && g.human !== null);
	const weak = paired.filter((g) => g.method === "auto" && g.confidence < WEAK_CONFIDENCE).length;
	const start = status.chapters.translateRange.from;
	const alignStep: StepFacts<{ groups: number; pairs: number; weak: number; start: number }> = {
		done: alignment.length > 0,
		summary:
			alignment.length > 0
				? `${plural(paired.length, "pair")} · ${weak} low-confidence · starts at raw ${start}`
				: "Pair the raw chapters with the fan-translated ones.",
		numbers: { groups: alignment.length, pairs: paired.length, weak, start },
	};

	let heldOut = 0;
	try {
		heldOut = holdoutRawIndexes(store).length;
	} catch {
		// No holdout recorded before the first learn.
	}
	const staleReason = bundle && !status.learned.current ? status.learned.reason : null;
	const learnStep: StepFacts<{ entries: number; heldOut: number }> = {
		done: status.learned.current,
		stale: staleReason !== null,
		summary: status.learned.current
			? `current · glossary ${plural(bundle?.glossary.entries.length ?? 0, "entry", "entries")} · ${plural(heldOut, "chapter")} held out`
			: staleReason !== null
				? `out of date: ${staleReason}`
				: "Learn the glossary and style from the aligned pairs.",
		engineProblem: engineProblem(engines, [
			[config.cheap, "cheap"],
			[config.translate, "translate"],
		]),
		numbers: { entries: bundle?.glossary.entries.length ?? 0, heldOut },
	};

	const from = prepassFrom(workspace);
	const span = { from, to: raw };
	const total = Math.max(0, raw - from + 1);
	const notes = store.listNotes(span);
	const ready = notes.filter((n) => settled(n, generation)).length;
	const blocked = notes.filter((n) => !isClean(n)).length;
	const prepassStep: StepFacts<typeof span & { total: number; ready: number; blocked: number }> = {
		done: total > 0 && ready === total && status.learned.current,
		summary:
			ready === total && total > 0
				? `${ready.toLocaleString("en-US")} of ${plural(total, "chapter")} have notes · ${blocked} blocked`
				: `${plural(total - ready, "chapter")} need notes`,
		engineProblem: engineProblem(engines, [[config.cheap, "cheap"]]),
		numbers: { ...span, total, ready, blocked },
	};

	const reports = evalRuns(workspace);
	const translateRan = runs.some((r) => r.command === "translate");
	const translateChoices = config.fallback
		? [config.translate, config.fallback]
		: [config.translate];
	const evalStep: StepFacts<{ reports: number; latestRunId: number | null }> = {
		done: reports.length > 0,
		optional: translateRan,
		summary:
			reports.length > 0
				? plural(reports.length, "report")
				: `No report yet: measures the cost per chapter on the ${plural(heldOut, "held-out chapter")}.`,
		engineProblem: routeProblem(engines, translateChoices),
		numbers: { reports: reports.length, latestRunId: reports[0]?.id ?? null },
	};

	const counts = status.chapters.translate;
	const translateStep: StepFacts<typeof counts> = {
		done: alignment.length > 0 && counts.pending === 0,
		summary:
			`${counts.done} done · ${counts.flagged} flagged · ${counts.refused} refused · ${counts.blocked} blocked · ${counts.pending} pending` +
			(counts.pending > 0
				? `. Next: translate the remaining ${plural(counts.pending, "chapter")}.`
				: ""),
		engineProblem: routeProblem(engines, translateChoices),
		numbers: counts,
	};

	const epub = epubFile(workspace);
	const currency = epub === null ? null : currencyOf(epubState(workspace));
	const translatedAny = store.listTranslations("translate").length > 0;
	const exportStep: StepFacts<{ epub: typeof epub; current: boolean }> = {
		done: translatedAny && currency === "current",
		summary: !translatedAny
			? "Nothing translated yet."
			: epub === null || currency === null
				? "Build the EPUB."
				: currency === "current"
					? `${epub.name} is up to date`
					: currency === "invalid"
						? `${epub.name} has to be built again`
						: `${epub.name} is not up to date`,
		numbers: { epub, current: translatedAny && currency === "current" },
	};

	const facts = {
		import: importStep,
		align: alignStep,
		learn: learnStep,
		prepass: prepassStep,
		eval: evalStep,
		translate: translateStep,
		export: exportStep,
	};

	// The first step not done (an eval skipped once translation began aside) is next;
	// later ones not done wait on it.
	let next: StepId | null = null;
	const steps: PipelineStep[] = [];
	for (const id of STEP_IDS) {
		const step: StepFacts<unknown> = facts[id];
		let state: StepState = "done";
		if (!step.done && step.optional) state = "optional";
		else if (!step.done && next === null) {
			next = id;
			state = step.stale ? "stale" : "next";
		} else if (!step.done) state = step.stale ? "stale" : "waiting";
		steps.push({ id, state, summary: step.summary, engineProblem: step.engineProblem ?? null });
	}

	// The clearance card (DESIGN section 10) is open while something is still
	// set aside: the bundle is stale, clean notes are older than the counter, a
	// translated chapter's row is stale, or translation had begun before the
	// last raise and no translate run has started since. A raise before any
	// translation (a novel's first alignment) pauses nothing.
	const oldNotes = notes.some((n) => isClean(n) && (n.generation ?? -1) < generation);
	const raisedAfter = store.clearanceRaisedAfterRun();
	const translateRuns = runs.filter((r) => r.command === "translate").map((r) => r.id);
	const notContinued =
		raisedAfter !== null &&
		translateRuns.some((id) => id <= raisedAfter) &&
		!translateRuns.some((id) => id > raisedAfter);
	const clearanceReason = staleReason ?? store.clearanceReason();
	const clearance =
		bundle !== null &&
		clearanceReason !== null &&
		(staleReason !== null || oldNotes || counts.setAside > 0 || notContinued)
			? { reason: clearanceReason, translationBegun: translateRuns.length > 0 }
			: null;

	const last = status.lastRun;
	const lock = lockStatus(workspace.paths.root);
	return {
		steps,
		next,
		/** The numbers behind each step's summary. */
		numbers: {
			import: importStep.numbers,
			align: alignStep.numbers,
			learn: learnStep.numbers,
			prepass: prepassStep.numbers,
			eval: evalStep.numbers,
			translate: translateStep.numbers,
			export: exportStep.numbers,
		},
		/** Why what was learned is out of date (the store's clause), or null when it is current or never learned. */
		staleReason,
		/**
		 * The clearance card while it is open: the store's reason, and whether a
		 * translate run had begun (the card then says translation is paused). Null otherwise.
		 */
		clearance,
		lastRun: last && { ...last, didNotFinish: last.outcome === null && !lock?.alive },
		spend: {
			totalUsd: status.spend.totalUsd,
			hasEstimate: status.spend.hasEstimate,
			budgetUsd: status.spend.budgetUsd,
		},
		fakeFolder: store.getMeta(FAKE_ENGINE_META_KEY) !== null,
	};
}

/**
 * Who holds the lock of the novel in `dir`, and its revision: a string that
 * changes whenever the novel may have (`novelRevision`). Opens no database, so
 * an open page can ask every few seconds, while a run or a terminal command
 * writes, whether its data is still what it shows (U32).
 */
export function revisionView(dir: string) {
	return { lock: lockStatus(dir), revision: novelRevision(dir) };
}

/** The alignment page: every group, the weak ones, and where translation starts. */
export function alignmentView(workspace: Workspace) {
	const { store } = workspace;
	const groups = store.getAlignment().map((group, position) => ({
		position,
		...group,
		weak:
			group.raw !== null &&
			group.human !== null &&
			group.method === "auto" &&
			group.confidence < WEAK_CONFIDENCE,
	}));
	return {
		groups,
		weak: groups.filter((g) => g.weak),
		pairs: groups.filter((g) => g.raw !== null && g.human !== null).length,
		/** The first raw chapter after the fan translation: where translation starts. */
		firstUntranslated: translateStart(store.getAlignment()),
		chapters: { raw: store.chapterCount("raw"), human: store.chapterCount("human") },
		weakConfidence: WEAK_CONFIDENCE,
	};
}

/**
 * The glossary page: what of the learned bundle may be shown
 * (`releasedLearned`, ADR 0002) and the novel's language. A stale bundle may
 * hold passages and terms from a chapter that is blocked now, so only the
 * owner's own (`manual`) entries are returned then, with how many others are
 * `hidden`, and the style guide, voices and examples are withheld. Throws a
 * plain sentence when a learned file is a link that leads out of the novel,
 * and the store's sentence, which names the file and quotes nothing from it,
 * when a learned file is not valid JSON (U44). The files are read before the
 * snapshot (U55). Each entry carries its `entryVersion`, which the edit dialog sends back (U56).
 */
export function learnedView(workspace: Workspace) {
	const read = withLearnedRead(workspace);
	const learned = read.store.snapshot(() => releasedLearned(read));
	return {
		...learned,
		glossary: learned.glossary.map((entry) => ({ ...entry, version: entryVersion(entry) })),
		sourceLang: workspace.config.book.sourceLang,
	};
}

/** A chapter the import receipt names: its side and number, never its title. */
export type ChapterRef = { side: Side; index: number };

/**
 * The titles of the chapters an import receipt names, as they may be shown
 * now (`releasedChapter`): null for one blocked or not cleared since, or gone.
 * The page asks again whenever the novel's revision moves, so a receipt never
 * keeps a title that was withdrawn after the import (U39).
 */
export function importTitles(workspace: Workspace, chapters: ChapterRef[]) {
	const { store } = workspace;
	return store.snapshot(() =>
		chapters.map(({ side, index }) => ({
			side,
			index,
			title: store.releasedChapter(side, index)?.title ?? null,
		})),
	);
}

/** Eval runs that wrote a report, newest first. */
export function evalReports(workspace: Workspace) {
	return evalRuns(workspace).map((run) => ({
		runId: run.id,
		startedAt: run.startedAt,
		endedAt: run.endedAt,
		outcome: run.outcome,
	}));
}

/**
 * One eval report, from its published record (`releasedEvalRun`, ADR 0002):
 * the markdown, its cost numbers (`facts`) and the held-out chapters the
 * reader can show from this run, while the record's generation is current. A
 * record built before the clearance changed may quote a chapter blocked since,
 * so it gives its numbers alone: no markdown and no chapters to read (and no
 * numbers either for a record written by an older Tsuzuki). Throws a plain
 * sentence for a run id without a record, and for a record that is a link
 * leading out of the novel folder.
 */
export function evalReport(workspace: Workspace, runId: number) {
	const released =
		Number.isSafeInteger(runId) && runId >= 1 ? releasedEvalRun(workspace, runId) : null;
	if (released === null) throw new Error(`There is no eval report for run ${runId}.`);
	if (released.current) {
		const { markdown, facts, chapters } = released.report;
		return {
			runId,
			current: true,
			/** Why the report's text is withheld, as the store's clause. Null when it is current. */
			reason: null,
			markdown,
			facts,
			chapters: chapters.flatMap((chapter) => (chapter.text === null ? [] : [chapter.rawIndex])),
		};
	}
	return {
		runId,
		current: false,
		reason: released.reason,
		markdown: "",
		facts: released.facts,
		chapters: [],
	};
}

/**
 * The export page: the EPUB's name, size and time, whether it is current and
 * why not, what the last build put in it, the Markdown chapter folder and its
 * file count, the remembered choice, and whether the database holds anything
 * to build.
 */
export function exportView(workspace: Workspace) {
	return workspace.store.snapshot(() => exportOf(workspace));
}

// `exportView`'s body, run inside its snapshot.
function exportOf(workspace: Workspace) {
	const { store, config } = workspace;
	const epub = epubFile(workspace);
	const state = epubState(workspace);
	const build = state.kind === "valid" ? state.manifest : null;
	return {
		epub,
		/** `current`, or why the file is not (see `EpubCurrency`). Null without a file. */
		currency: epub === null ? null : currencyOf(state),
		/** What a valid file holds, as its manifest counted it, and the choice it was built with. Null otherwise. */
		contents:
			epub === null || build === null ? null : { withHuman: build.withHuman, counts: build.counts },
		/** The folder of Markdown chapter files (out/chapters) and how many are in it (Fable 1). */
		markdown: markdownFiles(workspace),
		withHuman: config.export.withHuman,
		/** A translate row (a translation or a placeholder) exists, so a build has something to hold. */
		buildable: store.listTranslations("translate").length > 0,
	};
}

/**
 * What the EPUB download serves: the default EPUB's name and the bytes
 * `epubState` checked, or a status and a sentence. A file its manifest does
 * not vouch for is refused, never served or rebuilt by a GET. Serving these
 * bytes, not the path, means a file swapped after the check is never sent.
 */
export function epubDownload(
	workspace: Workspace,
): { name: string; bytes: Uint8Array } | { status: 404 | 409; refused: string } {
	const state = epubState(workspace);
	switch (state.kind) {
		case "none":
			return { status: 404, refused: "There is no EPUB yet. Build it on the Export page first." };
		case "invalid":
			return { status: 409, refused: epubInvalidText };
		case "valid":
			return { name: state.name, bytes: state.bytes };
	}
}

/**
 * The settings page: the config, each engine's readiness with its setup
 * sentence, the priced models, the price date, spend by purpose and the bun
 * version. Readiness is all it says about keys: no key or environment value is in it.
 */
export function settingsView(workspace: Workspace, engines: EngineProvider) {
	const { store, config } = workspace;
	const byPurpose = new Map<Purpose, { costUsd: number; hasEstimate: boolean }>();
	for (const row of store.spendByPurpose()) {
		const sum = byPurpose.get(row.purpose) ?? { costUsd: 0, hasEstimate: false };
		byPurpose.set(row.purpose, {
			costUsd: sum.costUsd + row.costUsd,
			hasEstimate: sum.hasEstimate || row.hasEstimate,
		});
	}
	return {
		config,
		engines: engineReport(engines).map((e) => ({ ...e, setup: ENGINE_SETUP[e.id] })),
		models: Object.keys(PRICES).filter(isModelId),
		pricesAsOf: PRICES_AS_OF,
		spend: {
			totalUsd: store.totalSpendUsd(),
			byPurpose: [...byPurpose].map(([purpose, sum]) => ({ purpose, ...sum })),
		},
		bun: Bun.version,
	};
}
