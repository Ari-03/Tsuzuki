// Read models for the novel pages other than the chapter table and reader.
// Each is a plain function of an open workspace (or a novel id), so it is
// tested without a browser. They read only: no lock, no store write, no engine call.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
	ENGINE_SETUP,
	engineReport,
	FAKE_ENGINE_META_KEY,
	holdoutRawIndexes,
	type LockStatus,
	lockStatus,
	notesCurrent,
	prepassFrom,
	requireEngine,
	statusReport,
	translateStart,
	WEAK_CONFIDENCE,
} from "../../../src/app/index.ts";
import { isModelId, PRICES, PRICES_AS_OF } from "../../../src/core/pricing.ts";
import type { RunRecord, Workspace } from "../../../src/core/store.ts";
import {
	type ChapterNotes,
	isClean,
	type ModelChoice,
	type Purpose,
	type TranslationStatus,
} from "../../../src/core/types.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { openWorkspace } from "../../../src/store/index.ts";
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

/** The library card of an open novel. */
export function workspaceSummary(id: string, workspace: Workspace): NovelSummary {
	const { store, config } = workspace;
	const rawCount = store.chapterCount("raw");
	const start = translateStart(store.getAlignment());
	const translated = store
		.listTranslations("translate")
		.filter((t) => t.rawIndex >= start && (t.status === "done" || t.status === "flagged")).length;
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
}

/**
 * The library card of novel `id`. A folder whose tsuzuki.json (or database)
 * cannot be read comes back as `{ error }` with the reason, so it is shown, not hidden.
 */
export function novelSummary(id: string, root?: string): NovelSummary {
	let workspace: Workspace;
	try {
		workspace = openWorkspace(novelDir(id, root));
	} catch (error) {
		return { id, error: errorText(error) };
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

// Notes the prepass would not ask for again: current, or not clean (a block is final).
const settled = (notes: ChapterNotes, generation: number) =>
	notesCurrent(notes, generation) || !isClean(notes);

// Eval run records that have a report file, newest first.
function evalRuns(workspace: Workspace): RunRecord[] {
	return workspace.store
		.listRuns()
		.filter((run) => existsSync(reportPath(workspace, run.id)))
		.reverse();
}

const reportPath = (workspace: Workspace, runId: number) =>
	join(workspace.paths.evalDir, `report-${runId}.md`);

// The EPUB file's facts, or null before the first export.
function epubFile(workspace: Workspace) {
	const path = workspace.paths.epub;
	const stats = statSync(path, { throwIfNoEntry: false });
	if (!stats?.isFile()) return null;
	return { name: basename(path), path, bytes: stats.size, builtAt: stats.mtimeMs };
}

// When the newest current translate row was saved (ms), or null when there is none.
function lastSavedAt(workspace: Workspace): number | null {
	const times = workspace.store.listTranslations("translate").map((t) => Date.parse(t.createdAt));
	return times.length > 0 ? Math.max(...times) : null;
}

/**
 * The pipeline page: each step's state and summary by DESIGN section 9, the
 * one step to do `next` (null when everything is done), why what was learned
 * is out of date, the last run (`didNotFinish` when it has no outcome and no
 * live process holds the novel), the spend and whether the fake engine was used here.
 */
export function pipelineView(workspace: Workspace, engines: EngineProvider) {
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
	const evalStep: StepFacts<{ reports: number; latestRunId: number | null }> = {
		done: reports.length > 0,
		optional: translateRan,
		summary:
			reports.length > 0
				? plural(reports.length, "report")
				: `No report yet: measures the cost per chapter on the ${plural(heldOut, "held-out chapter")}.`,
		engineProblem: engineProblem(engines, [[config.translate, "translate"]]),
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
		engineProblem: engineProblem(engines, [[config.translate, "translate"]]),
		numbers: counts,
	};

	const epub = epubFile(workspace);
	const saved = lastSavedAt(workspace);
	const exportStep: StepFacts<{ epub: typeof epub; current: boolean }> = {
		done: epub !== null && (saved === null || epub.builtAt >= saved),
		summary:
			saved === null
				? "Nothing translated yet."
				: epub === null
					? "Build the EPUB."
					: epub.builtAt >= saved
						? `${epub.name} is up to date`
						: `${epub.name} is older than the last saved chapter`,
		numbers: { epub, current: epub !== null && saved !== null && epub.builtAt >= saved },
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

	// The clearance card (DESIGN section 10) stays open from the moment what was
	// learned is set aside until translation continues: while learn is stale,
	// while clean notes from before the raise are the latest ones, and after a
	// translate run that paused was followed by learn and prepass but no
	// translate run yet. Translation rows carry no generation, so the run
	// history marks that last stretch.
	const oldNotes = notes.some((n) => isClean(n) && (n.generation ?? -1) < generation);
	const lastOf = (command: string) => runs.findLast((r) => r.command === command)?.id ?? 0;
	const lastTranslate = runs.findLast((r) => r.command === "translate");
	const awaitingTranslate =
		lastTranslate?.outcome === "paused" &&
		lastTranslate.id < lastOf("learn") &&
		lastOf("learn") < lastOf("prepass") &&
		counts.pending > 0;
	const clearanceReason = staleReason ?? store.clearanceReason();
	const clearance =
		bundle !== null &&
		clearanceReason !== null &&
		(staleReason !== null || oldNotes || awaitingTranslate)
			? { reason: clearanceReason, translationBegun: lastTranslate !== undefined }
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

/** The glossary page: entries, style guide, voices, examples, and whether the bundle is current. */
export function learnedView(workspace: Workspace) {
	const { store, config } = workspace;
	const bundle = workspace.loadLearned();
	const current = bundle !== null && bundle.generation === store.clearance();
	return {
		exists: bundle !== null,
		current,
		/** Why the bundle is out of date, when it exists and is not current. */
		reason:
			bundle !== null && !current ? (store.clearanceReason() ?? "the clearance changed") : null,
		sourceLang: config.book.sourceLang,
		glossary: bundle?.glossary.entries ?? [],
		styleGuide: bundle?.styleGuide ?? "",
		voices: bundle?.voices ?? [],
		examples: bundle?.examples ?? [],
	};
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
 * One eval report's markdown and the raw chapters it has side-by-side files
 * for. Throws a plain sentence for a run id without a report.
 */
export function evalReport(workspace: Workspace, runId: number) {
	const path = reportPath(workspace, runId);
	if (!Number.isSafeInteger(runId) || runId < 1 || !existsSync(path)) {
		throw new Error(`There is no eval report for run ${runId}.`);
	}
	const chaptersDir = join(workspace.paths.evalDir, String(runId));
	const chapters = existsSync(chaptersDir)
		? readdirSync(chaptersDir)
				.flatMap((name) => {
					const match = /^(\d+)\.md$/.exec(name);
					return match ? [Number(match[1])] : [];
				})
				.sort((a, b) => a - b)
		: [];
	return { runId, markdown: readFileSync(path, "utf8"), chapters };
}

/** The export page: the EPUB's name, size and time, the remembered choice, and chapter counts by state. */
export function exportView(workspace: Workspace) {
	const { store, config } = workspace;
	const translations = store.listTranslations("translate");
	const count = (status: TranslationStatus) =>
		translations.filter((t) => t.status === status).length;
	const epub = epubFile(workspace);
	const saved = lastSavedAt(workspace);
	return {
		epub,
		/** False when a chapter was saved after the EPUB was built. */
		current: epub !== null && (saved === null || epub.builtAt >= saved),
		withHuman: config.export.withHuman,
		chapters: {
			human: store.chapterCount("human"),
			translated: count("done"),
			flagged: count("flagged"),
			refused: count("refused"),
			blocked: count("blocked"),
		},
	};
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
