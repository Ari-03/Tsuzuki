// Align's pair check, learn, prepass, translate and eval as one typed entry
// point: `prepareRun` checks a command's preconditions and returns a run to
// drive, and `planTranslate`, `planAlign` and `planLearn` give the numbers a
// run would start with.
// The CLI and the web UI both call these; the run itself goes through
// `driveStep`, so the safety rules apply whoever started it.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { Job } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup, ChapterRange, ModelChoice, NovelConfig } from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import {
	type AlignOverride,
	type AlignSummary,
	alignGroups,
	currentLearned,
	isClean,
	learnStep,
	prepassStep,
	verifyStep,
} from "../knowledge/index.ts";
import { parseConfig } from "../store/index.ts";
import { HOLDOUT_META_KEY } from "../translate/chapters.ts";
import {
	buildChapterPrompt,
	buildPrefix,
	chapterCost,
	contextOf,
	holdoutRawIndexes,
	type JudgePlan,
	planJudge,
	retryFindingsOf,
	type TranslateStepOptions,
	translateStart,
	translateStep,
	writeEvalReport,
} from "../translate/index.ts";
import { type DriveOptions, driveStep, type StepOutcome } from "./drive.ts";
import { guardFakeMarker, noEngineSentence, requireEngine } from "./engines.ts";
import { exportBook, withdrawUnreleased } from "./export.ts";
import { requireBothSides } from "./novel.ts";

/** One-run changes to the novel's settings. `budgetUsd` is the exception: it is saved, since the budget belongs to the novel. */
export type RunOverrides = {
	engine?: string;
	model?: string;
	effort?: string;
	budgetUsd?: number;
	concurrency?: number;
};

/**
 * What to run, with the options each command takes. `align` pairs the
 * chapters with the owner's fixes, then runs the paid pair check of the weak
 * pairs (`align --verify`).
 */
export type RunRequest =
	| {
			command: "align";
			overrides: AlignOverride[];
			reset: boolean;
			/** The `revision` of the `planAlign` the owner confirmed, checked as translate's is. */
			confirmed?: string;
	  }
	| { command: "learn"; holdout: number | null }
	| { command: "prepass"; range: ChapterRange | null }
	| {
			command: "translate";
			range: ChapterRange | null;
			limit: number | null;
			retryFlagged: boolean;
			retryRefused: boolean;
			/** Only flagged chapters go, none untranslated in the range (the UI's Redo). Implies `retryFlagged`. */
			onlyFlagged?: boolean;
			run: RunOverrides;
			/** The `revision` of the plan the owner confirmed; `prepareRun` refuses with `PlanChanged` when the plan moved since. */
			confirmed?: string;
	  }
	| { command: "eval"; judge: boolean; run: RunOverrides; confirmed?: string };

/** A translate or eval request: the ones `planTranslate` can plan. */
export type TranslateRequest = Extract<RunRequest, { command: "translate" | "eval" }>;

/** The pair check's request: the one `planAlign` plans. */
export type AlignRequest = Extract<RunRequest, { command: "align" }>;

/** How the caller watches and steers a run: the parts of `driveStep`'s options that are not the run's own. */
export type RunHooks = Pick<DriveOptions<Job>, "endOnPause" | "attach" | "onJob" | "warn">;

/** How a run ended, and the sentences to show after the outcome (report path, glossary size, ...). */
export type RunReport = { outcome: StepOutcome; lines: string[] };

/** A run whose preconditions hold, ready to start. The caller holds the novel's lock around `prepareRun` and `run`. */
export type PreparedRun = {
	command: RunRequest["command"];
	choice: ModelChoice;
	concurrency: number;
	run(hooks: RunHooks): Promise<RunReport>;
};

/** What a translate or eval run would do, computed without a store write or an engine call. */
export type TranslatePlan = {
	/** Chapters the run sends to a provider. */
	jobs: number;
	/** Chapters the run saves as blocked without a call, since their notes block them. They cost nothing. */
	blocked: number;
	estimateUsd: number;
	/** The budget the run starts under: the request's `budgetUsd`, else the novel's. Null: no cap. */
	budgetUsd: number | null;
	/** Chapters in the plan that a provider refused before. */
	refusedBefore: number[];
	/** Pending chapters left out until a prepass checks them. */
	needsPrepass: number[];
	choice: ModelChoice;
	/**
	 * Where the chapters sent go: each distinct route (the models a chapter is
	 * asked, in order, the next one only after a refusal, built from the
	 * engines usable now) and how many chapters take it. It names what is
	 * called: a chapter the primary refused before goes to the fallback alone.
	 */
	routes: { route: ModelChoice[]; chapters: number }[];
	/**
	 * Set when a chapter or judge call the run would make has no usable engine
	 * (none of the translate engine and the fallback is set up): the plain
	 * sentence naming each engine and what to set up. A start refuses with it.
	 */
	noEngine: string | null;
	/** The judge calls of an eval with `judge`, apart from the chapters; null when nothing is judged. */
	judge: JudgePlan | null;
	/** The first prompt the run would send, or null when it sends none. */
	prompt: { rawIndex: number; prefix: string; body: string } | null;
	/** Stale translated chapters the run keeps for free: their prompt is unchanged (ADR 0002). */
	restamped: number;
	/** Stale translated chapters among the jobs: their prompt changed, so they are bought again. */
	retranslated: number;
	/**
	 * sha256 of everything above plus the job list (each job's id, estimate
	 * and route: the engines and models it goes to, in order) and the
	 * clearance generation. A start request carries it as `confirmed`, so a
	 * run whose jobs, models, cost, budget or prompt moved since the owner
	 * looked is refused.
	 */
	revision: string;
};

/** What the pair check (an `align` run) would do, computed without a store write or an engine call. */
export type AlignPlan = {
	/** The cheap model that checks the pairs. */
	choice: ModelChoice;
	/** The novel's budget the run starts under. Null: no cap. */
	budgetUsd: number | null;
	/** Pairs it asks about, each after the content check of its unchecked raw chapters. */
	checks: number;
	estimateUsd: number;
	/**
	 * sha256 of everything above plus the pairing the run saves first (the
	 * request's fixes applied), its jobs and the clearance generation. A start
	 * carries it as `confirmed`, as a translate start does.
	 */
	revision: string;
};

/** One model a learn run calls: what for, how many calls at most, and their estimated cost. */
export type LearnModelPlan = {
	/** `cheap`: the content checks and the terms of each pair. `translate`: the style guide and voices. */
	role: "cheap" | "translate";
	choice: ModelChoice;
	calls: number;
	estimateUsd: number;
};

/** What a learn run would do, computed without a store write or an engine call. */
export type LearnPlan = {
	/** The holdout the run learns with: the request's, else the novel's. */
	holdout: number;
	/** Every model learn calls, cheap first. A cached reply costs nothing, so `calls` is at most. */
	models: LearnModelPlan[];
	/** The sum over `models`. */
	estimateUsd: number;
	/**
	 * Set when `holdout` moves the recorded split: every translated chapter is
	 * set aside then (ADR 0002), since the learned bundle, and so every prompt,
	 * changes. `chapters` counts those translate would otherwise keep, by the
	 * projection a translate plan makes, and `estimateUsd` is what buying them
	 * again costs on the translate model, priced as translate prices a job. It
	 * is the most it costs: a chapter whose prompt the new bundle leaves as it
	 * was is kept for free. Null when the split stays.
	 */
	holdoutChange: { chapters: number; estimateUsd: number } | null;
};

/** A start whose `confirmed` revision is no longer the plan's: what would be sent changed. */
export class PlanChanged extends Error {
	override name = "PlanChanged";
	constructor() {
		super(
			"What this run would send has changed since you confirmed it. Look at the numbers again, then start.",
		);
	}
}

/** An engine, model or effort override the tsuzuki.json rules refuse. `detail` says which rule. */
export class InvalidOverride extends Error {
	override name = "InvalidOverride";
	constructor(readonly detail: string) {
		super(`Invalid engine, model or effort: ${detail}.`);
	}
}

/**
 * The revision of a plan: the sha256 of `value` as JSON. A start that carries
 * a `confirmed` revision plans again under the lock and must match it.
 */
const revisionOf = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Throws `PlanChanged` when a start's `confirmed` revision is not the plan's as it is now. */
function requireConfirmed(confirmed: string | undefined, revision: () => string): void {
	if (confirmed !== undefined && revision() !== confirmed) throw new PlanChanged();
}

/**
 * `workspace` with its learned bundle read now, which every later
 * `loadLearned` hands back. `readLearned` checks the bundle's stamp in the
 * database before and after reading the files. Inside `store.snapshot` both
 * checks see the frozen stamp while the files are live, so a learn save in
 * progress would pass as current (U55). Call this outside any snapshot, then
 * read the rest inside one: the plans here and the web UI's views do. A read
 * that throws (a link out, broken JSON) throws again from `loadLearned`, so
 * only a reader that uses the bundle fails. `paths` and `config` are copied
 * as they are now.
 */
export function withLearnedRead(workspace: Workspace): Workspace {
	let load: Workspace["loadLearned"];
	try {
		const bundle = workspace.loadLearned();
		load = () => bundle;
	} catch (error) {
		load = () => {
			throw error;
		};
	}
	return { ...workspace, loadLearned: load };
}

/**
 * Checks the command's preconditions, throwing the same plain sentences as the
 * CLI always has, and saves a new budget once they hold. Every check comes
 * before any write, the fake-engine folder guard first, so a refused command
 * changes nothing (U75): no setting, pairing, withdrawal or run. Nothing is
 * sent and no run is recorded until `run` is called.
 */
export function prepareRun(
	workspace: Workspace,
	engines: EngineProvider,
	request: RunRequest,
): PreparedRun {
	guardFakeMarker(workspace);
	switch (request.command) {
		case "align":
			return prepareAlign(workspace, engines, request);
		case "learn":
			return prepareLearn(workspace, engines, request.holdout);
		case "prepass":
			return preparePrepass(workspace, engines, request.range);
		case "translate":
		case "eval":
			return prepareTranslate(workspace, engines, request);
	}
}

/**
 * The job count, estimated cost and first prompt of a translate or eval run,
 * after the same preconditions `prepareRun` checks except the engine's
 * availability, and for an eval with `judge` the judge calls it would add.
 * Counts the stale rows the run would restamp and those it buys again, and
 * hashes it all with the budget the run would start under into `revision`.
 * The learned files are read first (`withLearnedRead`), every other read in
 * one store snapshot, and everything after the restamps (judge calls, first
 * prompt) comes from the step's projection of them. Each job's route names
 * the engines `engines` has usable now. Saves nothing, not even the budget or
 * a restamp.
 */
export function planTranslate(
	unread: Workspace,
	engines: EngineProvider,
	request: TranslateRequest,
): TranslatePlan {
	const workspace = withLearnedRead(unread);
	return workspace.store.snapshot(() => {
		const { choice, options } = translateSetup(workspace, request);
		const step = translateStep(workspace, engines, 0, { ...options, planOnly: true });
		const sent = step.jobs.filter((job) => !job.local);
		const routes = new Map<string, { route: ModelChoice[]; chapters: number }>();
		for (const { route } of sent) {
			const key = JSON.stringify(route);
			const seen = routes.get(key);
			if (seen) seen.chapters += 1;
			else routes.set(key, { route, chapters: 1 });
		}
		const judge =
			request.command === "eval" && request.judge
				? planJudge(workspace, {
						choice,
						judge: judgeChoiceOf(workspace.config, engines, choice),
						step,
					})
				: null;
		// A job's route holds only usable engines, so an empty one has none (U69); so does a judge
		// whose model's engine is not ready.
		const stranded =
			sent.some((job) => job.route.length === 0) ||
			(judge !== null && judge.calls > 0 && engines(judge.choice.engine).kind !== "ready");
		const { fallback } = workspace.config;
		const plan = {
			jobs: sent.length,
			blocked: step.jobs.length - sent.length,
			estimateUsd: sent.reduce((sum, job) => sum + job.estimateUsd, 0),
			budgetUsd: request.run.budgetUsd ?? workspace.config.budgetUsd,
			refusedBefore: sent
				.filter((job) => step.project(job.rawIndex).row?.status === "refused")
				.map((job) => job.rawIndex),
			needsPrepass: step.needsPrepass,
			choice,
			routes: [...routes.values()],
			noEngine: stranded
				? noEngineSentence(engines, fallback ? [choice, fallback] : [choice])
				: null,
			judge,
			prompt: firstPrompt(workspace, step, options),
			restamped: step.restamped.length,
			retranslated: step.retranslated.length,
		};
		// Each job's route too: a new fallback model sends a refused chapter elsewhere (U59), and
		// a fallback that became usable is asked after a refusal (U69).
		const jobs = step.jobs.map((job) => [job.id, job.estimateUsd, job.route]);
		return { ...plan, revision: revisionOf({ generation: step.generation, jobs, plan }) };
	});
}

/**
 * What the pair check would send and cost: the pairing `align` would save
 * for `request` (computed, not saved), the pairs it then checks on the cheap
 * model, and the budget it starts under, hashed into `revision`. The learned
 * files are read first, the rest in one store snapshot. Saves nothing.
 */
export function planAlign(unread: Workspace, request: AlignRequest): AlignPlan {
	const workspace = withLearnedRead(unread);
	return workspace.store.snapshot(() => {
		const { config, store } = workspace;
		requireBothSides(workspace);
		const groups = alignGroups(workspace, request);
		const step = verifyStep(workspace, PLANNING, 0, groups);
		const plan = {
			choice: config.cheap,
			budgetUsd: config.budgetUsd,
			checks: step.jobs.length,
			estimateUsd: step.jobs.reduce((sum, job) => sum + job.estimateUsd, 0),
		};
		const jobs = step.jobs.map((job) => [job.id, job.estimateUsd]);
		return { ...plan, revision: revisionOf({ generation: store.clearance(), groups, jobs, plan }) };
	});
}

// A provider for building steps to plan with: every engine is ready, and none is ever called.
const PLANNING: EngineProvider = (id) => ({
	kind: "ready",
	engine: { id, complete: () => Promise.reject(new Error("Planning sends nothing.")) },
});

/**
 * The calls a learn run with `holdout` (null: the novel's) would make on each
 * model, and what a changed holdout sets aside, after the preconditions
 * `prepareRun` checks except the engines' availability. Every read is in one
 * store snapshot, after the learned files (`withLearnedRead`). Saves
 * nothing, not even the holdout.
 */
export function planLearn(unread: Workspace, holdout: number | null): LearnPlan {
	const workspace = withLearnedRead(unread);
	return workspace.store.snapshot(() => {
		const { config, store } = workspace;
		requireAlignment(workspace);
		const learning = holdout ?? config.holdout;
		const step = learnStep(workspace, PLANNING, 0, { holdout: learning, planOnly: true });
		const models: LearnModelPlan[] = [
			{ role: "cheap", choice: config.cheap, ...step.calls.cheap },
			{ role: "translate", choice: config.translate, ...step.calls.translate },
		];
		const recorded = store.getMeta(HOLDOUT_META_KEY);
		return {
			holdout: learning,
			models,
			estimateUsd: models.reduce((sum, m) => sum + m.estimateUsd, 0),
			holdoutChange:
				recorded !== null && Number(recorded) !== step.holdoutFrom
					? setAsideByLearn(workspace)
					: null,
		};
	});
}

/**
 * The translated chapters a learn with a new holdout sets aside, and the cost
 * of buying them again. With a current bundle, those a translate plan now
 * keeps (released, or restamped for free); with a stale one, nothing is kept
 * now, so those whose notes do not block them, which an unchanged split
 * would have kept.
 */
function setAsideByLearn(workspace: Workspace): { chapters: number; estimateUsd: number } {
	const { store, config } = workspace;
	const bundle = workspace.loadLearned();
	if (!bundle) return { chapters: 0, estimateUsd: 0 };
	const learned = currentLearned(workspace, store.clearance());
	const translated = store
		.listTranslations("translate")
		.filter((t) => t.rawIndex >= translateStart(store.getAlignment()))
		.filter((t) => t.status === "done" || t.status === "flagged")
		.map((t) => t.rawIndex);
	const project = learned
		? translateStep(workspace, PLANNING, 0, {
				purpose: "translate",
				range: null,
				limit: null,
				retryFlagged: false,
				choice: config.translate,
				planOnly: true,
			}).project
		: null;
	const kept = translated.filter((i) =>
		project ? project(i).released : isClean(store.getNotes(i)),
	);
	const priceOf = chapterCost(workspace, buildPrefix(bundle, config).prefix, bundle.lengthRatio);
	return {
		chapters: kept.length,
		estimateUsd: kept.reduce((sum, i) => sum + priceOf(i, config.translate.model), 0),
	};
}

/** The first prompt a translate or eval step would send, as its worker builds it, or null. */
function firstPrompt(
	workspace: Workspace,
	step: ReturnType<typeof translateStep>,
	options: TranslateStepOptions,
): TranslatePlan["prompt"] {
	const { store, config } = workspace;
	// The first job that is sent: a blocked chapter is saved as blocked, never sent or shown.
	const first = step.jobs.find((job) => !job.local);
	const { generation } = step;
	const learned = currentLearned(workspace, generation);
	const chapter = first ? store.getChapter("raw", first.rawIndex) : null;
	if (!learned || !chapter) return null;

	// The same inputs the worker uses for its prompt, the retry note from the row as restamped.
	const { prefix, prefixHash } = buildPrefix(learned, config);
	const prompt = buildChapterPrompt({
		prefix,
		prefixHash,
		learned,
		config,
		chapter,
		...contextOf(workspace, chapter.index, generation),
		retryFindings: retryFindingsOf(
			step.project(chapter.index).row,
			options.retryFlagged,
			generation,
		),
	});
	return { rawIndex: chapter.index, prefix: prompt.prefix, body: prompt.body };
}

/**
 * The warning for pending chapters left out because they have no current
 * prepass notes, or null when there are none. Translate and eval never send
 * an unchecked chapter.
 */
export function needsPrepassWarning(needsPrepass: number[]): string | null {
	if (needsPrepass.length === 0) return null;
	return `Warning: ${needsPrepass.length} chapters in range have no current prepass notes and were skipped until a successful \`tsuzuki prepass\` checks them: ${needsPrepass.join(", ")}`;
}

/** `needsPrepassWarning` through the run's `warn` hook. */
function warnNeedsPrepass(hooks: RunHooks, needsPrepass: number[]): void {
	const warning = needsPrepassWarning(needsPrepass);
	if (warning !== null) hooks.warn(warning);
}

/** The judge's model: the fallback when its engine is ready, otherwise the translate choice. */
function judgeChoiceOf(config: NovelConfig, engines: EngineProvider, choice: ModelChoice) {
	const { fallback } = config;
	return fallback && engines(fallback.engine).kind === "ready" ? fallback : choice;
}

function requireAlignment(workspace: Workspace): void {
	if (workspace.store.getAlignment().length === 0) {
		throw new Error("No alignment yet. Run `tsuzuki align` first.");
	}
}

function requireLearned(workspace: Workspace): void {
	if (!workspace.loadLearned()) throw new Error("No glossary yet. Run `tsuzuki learn` first.");
}

/** The translate choice with `run`'s engine, model and effort applied, validated by the tsuzuki.json rules. */
function choiceWith(config: NovelConfig, run: RunOverrides): ModelChoice {
	const candidate = {
		...config,
		translate: {
			...config.translate,
			...(run.engine !== undefined && { engine: run.engine }),
			...(run.model !== undefined && { model: run.model }),
			...(run.effort !== undefined && { effort: run.effort }),
		},
	};
	try {
		return parseConfig(candidate).translate;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new InvalidOverride(message.replace(/^Invalid tsuzuki\.json: translate\./, ""));
	}
}

/**
 * Pairs the chapters, then checks the weak pairs with the cheap model as a
 * run, so its jobs and cost show and pause, stop and the budget apply. With
 * `confirmed`, plans again first (`planAlign`) and throws `PlanChanged`
 * unless the revision is the same. The pairing is computed here, so an
 * invalid fix throws before anything is written (U75), and `run` saves
 * exactly it. The pairing is saved, and the files of what it sets aside
 * withdrawn, before the check starts, so they are gone even while the check
 * is paused; running it again checks only the pairs not verified yet. The
 * run's lines say how the alignment stands (`alignLines`).
 */
function prepareAlign(
	workspace: Workspace,
	engines: EngineProvider,
	request: AlignRequest,
): PreparedRun {
	const { config } = workspace;
	requireBothSides(workspace);
	requireEngine(engines, config.cheap, "cheap");
	requireConfirmed(request.confirmed, () => planAlign(workspace, request).revision);
	const groups = alignGroups(workspace, { overrides: request.overrides, reset: request.reset });
	return {
		command: "align",
		choice: config.cheap,
		concurrency: config.concurrency,
		async run(hooks) {
			workspace.store.saveAlignment(groups);
			// A changed pairing raises the generation; a check paused for budget may wait long, so
			// what it set aside leaves the owner's files now, not when the run ends (U65).
			await withdrawUnreleased(workspace).catch((error: unknown) => {
				const reason = error instanceof Error ? error.message : String(error);
				hooks.warn(`Could not remove the files of chapters set aside: ${reason}`);
			});
			const built: { step: ReturnType<typeof verifyStep> | null } = { step: null };
			const outcome = await driveStep(
				(runId, metered) => {
					built.step = verifyStep(workspace, metered, runId);
					return built.step;
				},
				{ ...hooks, workspace, engines, command: "align", concurrency: config.concurrency },
			);
			const { step } = built;
			return { outcome, lines: step ? alignLines(step.summary(), step.skipped) : [] };
		},
	};
}

/**
 * How an alignment stands, in plain sentences: groups and pairs, the weak
 * groups to check, the groups the pair check left out as blocked or
 * unchecked, and where translation starts. `tsuzuki align` prints them.
 */
export function alignLines(summary: AlignSummary, skipped: number): string[] {
	const { groups, weak, firstUntranslatedRaw } = summary;
	const paired = groups.filter((g) => g.raw && g.human).length;
	return [
		`${groups.length} groups, ${paired} with both sides.`,
		...(weak.length > 0
			? [
					`${weak.length} low-confidence groups (check them, fix with --set):`,
					...weak.map((g) => `  ${describeGroup(g)}`),
				]
			: []),
		...(skipped > 0
			? [
					`${skipped} groups were not verified because a chapter is blocked or could not be checked for minors in sexual content.`,
				]
			: []),
		`Translation starts at raw chapter ${firstUntranslatedRaw}.`,
	];
}

const rangeText = (range: ChapterRange | null) =>
	range === null ? "none" : range.from === range.to ? `${range.from}` : `${range.from}–${range.to}`;

/** One group as `tsuzuki align` lists it: its ranges, confidence and how it was set. */
export const describeGroup = (g: AlignmentGroup) =>
	`raw ${rangeText(g.raw)} = human ${rangeText(g.human)}  (${g.confidence.toFixed(2)}, ${g.method})`;

/** Learns from the aligned pairs before the holdout. A new holdout is saved once the run records the split. */
function prepareLearn(
	workspace: Workspace,
	engines: EngineProvider,
	holdoutOverride: number | null,
): PreparedRun {
	const { config } = workspace;
	requireAlignment(workspace);
	requireEngine(engines, config.cheap, "cheap");
	requireEngine(engines, config.translate, "translate");
	const holdout = holdoutOverride ?? config.holdout;
	return {
		command: "learn",
		choice: config.cheap,
		concurrency: config.concurrency,
		async run(hooks) {
			// The step itself, not copies of its getters: `skipped` and `rebuilt` change as the
			// workers check chapters and `finish` saves, so they are read once the run settles.
			const built: { step: ReturnType<typeof learnStep> | null } = { step: null };
			const outcome = await driveStep(
				(runId, metered) => {
					const step = learnStep(workspace, metered, runId, { holdout });
					// The split is now recorded, so a bare `tsuzuki learn` (as a pause asks for) keeps it.
					if (holdout !== workspace.config.holdout) {
						workspace.saveConfig({ ...workspace.config, holdout });
					}
					built.step = step;
					return step;
				},
				{ ...hooks, workspace, engines, command: "learn", concurrency: config.concurrency },
			);
			const skipped = built.step?.skipped ?? 0;
			const rebuilt = built.step?.rebuilt ?? null;
			const lines: string[] = [];
			if (skipped > 0) {
				lines.push(
					`${skipped} aligned pairs were left out of learning because a chapter is blocked or could not be checked for minors in sexual content.`,
				);
			}
			if (outcome.kind === "finished") {
				if (rebuilt !== null) {
					lines.push(
						`The glossary was rebuilt because ${rebuilt}. Entries with "origin": "manual" were kept; other hand edits were not.`,
					);
				}
				const learned = workspace.loadLearned();
				lines.push(
					`Glossary: ${learned?.glossary.entries.length ?? 0} entries in ${workspace.paths.glossary}.`,
				);
			}
			return { outcome, lines };
		},
	};
}

/** Notes and content flags for the raw chapters in `range` (default: from the prepass start). */
function preparePrepass(
	workspace: Workspace,
	engines: EngineProvider,
	range: ChapterRange | null,
): PreparedRun {
	const { config } = workspace;
	requireLearned(workspace);
	requireEngine(engines, config.cheap, "cheap");
	return {
		command: "prepass",
		choice: config.cheap,
		concurrency: config.concurrency,
		async run(hooks) {
			const outcome = await driveStep(
				(runId, metered) => prepassStep(workspace, metered, runId, range),
				{ ...hooks, workspace, engines, command: "prepass", concurrency: config.concurrency },
			);
			return { outcome, lines: [] };
		},
	};
}

/**
 * Preconditions and step options shared by a translate or eval run and its
 * plan: a glossary, a recorded holdout for eval, and a valid model choice.
 */
function translateSetup(workspace: Workspace, request: TranslateRequest) {
	requireLearned(workspace);
	if (request.command === "eval") holdoutRawIndexes(workspace.store);
	const choice = choiceWith(workspace.config, request.run);
	const options: TranslateStepOptions =
		request.command === "eval"
			? { purpose: "eval", range: null, limit: null, retryFlagged: false, choice }
			: {
					purpose: "translate",
					range: request.range,
					limit: request.limit,
					retryFlagged: request.retryFlagged || request.onlyFlagged === true,
					onlyFlagged: request.onlyFlagged === true,
					retryRefused: request.retryRefused,
					choice,
				};
	return { choice, options };
}

/**
 * Translate saves each chapter and rebuilds the EPUB as it goes; eval
 * translates the holdout blind, then writes its report in `finish`, with an
 * optional judge on the fallback model when that engine is ready. Plans
 * first (`planTranslate`): with `confirmed`, throws `PlanChanged` unless the
 * revision is the same, and it requires exactly the engines the plan's
 * routes name, so a run the plan sends to the fallback alone needs no
 * primary; it refuses with `noEngine` when a call it would make has none
 * (U68, U69). The caller holds the novel's lock, so nothing moves between
 * this check and the run.
 */
function prepareTranslate(
	workspace: Workspace,
	engines: EngineProvider,
	request: TranslateRequest,
): PreparedRun {
	const { choice, options } = translateSetup(workspace, request);
	const concurrency = request.run.concurrency ?? workspace.config.concurrency;
	const plan = planTranslate(workspace, engines, request);
	requireConfirmed(request.confirmed, () => plan.revision);
	if (plan.noEngine !== null) throw new Error(plan.noEngine);
	const { budgetUsd } = request.run;
	if (budgetUsd !== undefined) workspace.saveConfig({ ...workspace.config, budgetUsd });
	const { command } = request;
	const judgeChoice = judgeChoiceOf(workspace.config, engines, choice);
	const judge = request.command === "eval" && request.judge;

	return {
		command,
		// The model the run calls first, as the plan routes it: the fallback when only it is usable.
		choice: plan.routes[0]?.route[0] ?? choice,
		concurrency,
		async run(hooks) {
			const written: { reportPath: string | null } = { reportPath: null };
			const outcome = await driveStep(
				(runId, metered) => {
					const step = translateStep(workspace, metered, runId, options);
					warnNeedsPrepass(hooks, step.needsPrepass);
					if (command === "translate") return step;
					const { generation } = step;
					return {
						...step,
						finish: async (signal: AbortSignal) => {
							const judging = judge ? { engines: metered, choice: judgeChoice, signal } : null;
							const report = await writeEvalReport(workspace, runId, {
								choice,
								judge: judging,
								generation,
							});
							written.reportPath = report.reportPath;
						},
					};
				},
				{
					...hooks,
					workspace,
					engines,
					command,
					concurrency,
					...(command === "translate" && {
						rebuildEpub: async () => {
							await exportBook(workspace, {
								withHuman: workspace.config.export.withHuman,
								epubPath: null,
							});
						},
					}),
				},
			);
			const lines: string[] = [];
			if (command === "translate" && existsSync(workspace.paths.epub)) {
				lines.push(`EPUB: ${workspace.paths.epub}`);
			}
			if (written.reportPath !== null) lines.push(`Report: ${written.reportPath}`);
			return { outcome, lines };
		},
	};
}
