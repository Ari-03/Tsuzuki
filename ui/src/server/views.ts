// Read models for the novel pages other than the chapter table and reader.
// Each is a plain function of an open workspace (or a novel id), so it is
// tested without a browser. They read only: no lock, no store write, no engine call.

import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
	ENGINE_SETUP,
	engineReport,
	epubState,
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
import { readInside } from "../../../src/core/fs.ts";
import { isModelId, PRICES, PRICES_AS_OF } from "../../../src/core/pricing.ts";
import type { RunRecord, Workspace } from "../../../src/core/store.ts";
import {
	type ChapterNotes,
	isClean,
	type ModelChoice,
	type Purpose,
} from "../../../src/core/types.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { evalStamp, novelDir, staysInside } from "./library.ts";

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
		.filter((run) => inNovel(workspace, reportPath(workspace, run.id)))
		.reverse();
}

const reportPath = (workspace: Workspace, runId: number) =>
	join(workspace.paths.evalDir, `report-${runId}.md`);

// True when `path` exists and no link along it leads out of the novel folder.
const inNovel = (workspace: Workspace, path: string) =>
	existsSync(path) && staysInside(workspace.paths.root, path);

// The EPUB file's facts, or null before the first export.
function epubFile(workspace: Workspace) {
	const path = workspace.paths.epub;
	const stats = statSync(path, { throwIfNoEntry: false });
	if (!stats?.isFile() || !staysInside(workspace.paths.root, path)) return null;
	return { name: basename(path), path, bytes: stats.size, builtAt: stats.mtimeMs };
}

/**
 * Whether the EPUB may be offered as it is: `current`; `cleared` when its stamp
 * is missing or older than the clearance generation, so it may hold a chapter
 * blocked since (ADR 0001); `older` when a chapter was saved after it was built.
 */
type EpubCurrency = "current" | "cleared" | "older";

function epubCurrency(
	workspace: Workspace,
	epub: { builtAt: number } | null,
	saved: number | null,
): EpubCurrency {
	if (epubState(workspace).kind !== "valid") return "cleared";
	return epub !== null && saved !== null && epub.builtAt < saved ? "older" : "current";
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
	const epubState = epubCurrency(workspace, epub, saved);
	const exportStep: StepFacts<{ epub: typeof epub; current: boolean }> = {
		done: epub !== null && epubState === "current",
		summary:
			saved === null
				? "Nothing translated yet."
				: epub === null
					? "Build the EPUB."
					: epubState === "current"
						? `${epub.name} is up to date`
						: epubState === "cleared"
							? `${epub.name} was built before the clearance changed`
							: `${epub.name} is older than the last saved chapter`,
		numbers: { epub, current: epub !== null && saved !== null && epubState === "current" },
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

/**
 * The glossary page: entries, style guide, voices, examples, and whether the
 * bundle is current. A stale bundle may hold passages and terms from a chapter
 * that is blocked now (ADR 0001), so only the owner's own (`manual`) entries
 * are returned then, and the style guide, voices and examples are withheld.
 */
export function learnedView(workspace: Workspace) {
	const { store, config } = workspace;
	const bundle = workspace.loadLearned();
	const current = bundle !== null && bundle.generation === store.clearance();
	const shown = current ? bundle : null;
	return {
		exists: bundle !== null,
		current,
		/** Why the bundle is out of date, when it exists and is not current. */
		reason:
			bundle !== null && !current ? (store.clearanceReason() ?? "the clearance changed") : null,
		sourceLang: config.book.sourceLang,
		glossary: current
			? (bundle?.glossary.entries ?? [])
			: (bundle?.glossary.entries.filter((entry) => entry.origin === "manual") ?? []),
		styleGuide: shown?.styleGuide ?? "",
		voices: shown?.voices ?? [],
		examples: shown?.examples ?? [],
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

// The report's sections after its title, in the order renderReport writes them. The first
// two hold only numbers, model names and statuses; every later one may quote chapter text.
const NUMBER_SECTIONS = ["## Cost", "## Chapters"];

/**
 * Report `markdown` cut to its title, opening line and number-only sections.
 * Cut by position, not by heading text alone, so a quote that happens to
 * contain "## Cost" cannot carry text through.
 */
function numbersOnly(markdown: string): string {
	const [head = "", ...sections] = markdown.split(/\n(?=## )/);
	const kept: string[] = [];
	for (const [i, heading] of NUMBER_SECTIONS.entries()) {
		const section = sections[i];
		if (section?.split("\n", 1)[0] !== heading) break;
		kept.push(section);
	}
	return `${[head, ...kept].join("\n").trimEnd()}\n`;
}

/**
 * One eval report: its markdown, whether its stamp is current, and the
 * held-out chapters the reader can show from this run. A report whose stamp
 * (eval/report-<runId>.json) is missing or older than the clearance
 * generation may quote a chapter blocked since (ADR 0001): its text-bearing
 * sections are cut and it has no chapters to read. Throws a plain sentence
 * for a run id without a report.
 */
export function evalReport(workspace: Workspace, runId: number) {
	const { store } = workspace;
	const path = reportPath(workspace, runId);
	// A report that is a link leading out of the novel is treated as missing.
	if (!Number.isSafeInteger(runId) || runId < 1 || !inNovel(workspace, path)) {
		throw new Error(`There is no eval report for run ${runId}.`);
	}
	const saved = evalStamp(workspace, runId);
	const current = saved !== null && saved.generation === store.clearance();
	const markdown = readInside(workspace.paths.root, path)?.toString("utf8") ?? "";
	return {
		runId,
		current,
		/** Why the report's text is withheld, as the store's clause. Null when it is current. */
		reason: current ? null : (store.clearanceReason() ?? "the clearance changed"),
		markdown: current ? markdown : numbersOnly(markdown),
		chapters: current
			? saved.chapters.flatMap((chapter) => (chapter.text === null ? [] : [chapter.rawIndex]))
			: [],
	};
}

/**
 * The export page: the EPUB's name, size and time, whether it is current and
 * why not, what the last build put in it, the remembered choice, and whether
 * the database holds anything to build.
 */
export function exportView(workspace: Workspace) {
	const { store, config } = workspace;
	const epub = epubFile(workspace);
	const state = epubState(workspace);
	const build = state.kind === "valid" ? state.manifest : null;
	return {
		epub,
		/** `current`, or why the file is out of date (see `EpubCurrency`). */
		currency: epub === null ? null : epubCurrency(workspace, epub, lastSavedAt(workspace)),
		/** What the file holds, as its build counted it, and the choice it was built with. Null without a stamp. */
		contents:
			epub === null || build === null ? null : { withHuman: build.withHuman, counts: build.counts },
		withHuman: config.export.withHuman,
		/** A translate row (a translation or a placeholder) exists, so a build has something to hold. */
		buildable: store.listTranslations("translate").length > 0,
	};
}

/**
 * What the EPUB download serves: the default EPUB's path, or a status and a
 * sentence. A file whose stamp is not current is refused, never served or
 * rebuilt by a GET.
 */
export function epubDownload(
	workspace: Workspace,
): { path: string } | { status: 404 | 409; refused: string } {
	const epub = epubFile(workspace);
	if (epub === null) {
		return { status: 404, refused: "There is no EPUB yet. Build it on the Export page first." };
	}
	if (epubCurrency(workspace, epub, null) === "cleared") {
		return {
			status: 409,
			refused:
				"This EPUB was built before the clearance changed, so it may hold a chapter that is blocked now. Build it again on the Export page.",
		};
	}
	return { path: epub.path };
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
