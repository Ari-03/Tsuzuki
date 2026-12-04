// Learn, prepass, translate and eval as one typed entry point: `prepareRun`
// checks a command's preconditions and returns a run to drive, and
// `planTranslate` gives the numbers a translate or eval run would start with.
// The CLI and the web UI both call these; the run itself goes through
// `driveStep`, so the safety rules apply whoever started it.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { Job } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { ChapterRange, ModelChoice, NovelConfig } from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { currentLearned, learnStep, prepassStep } from "../knowledge/index.ts";
import { parseConfig } from "../store/index.ts";
import {
	buildChapterPrompt,
	buildPrefix,
	contextOf,
	holdoutRawIndexes,
	type JudgePlan,
	planJudge,
	retryFindingsOf,
	type TranslateStepOptions,
	translateStep,
	writeEvalReport,
} from "../translate/index.ts";
import { type DriveOptions, driveStep, type StepOutcome } from "./drive.ts";
import { requireEngine } from "./engines.ts";
import { exportBook } from "./export.ts";

/** One-run changes to the novel's settings. `budgetUsd` is the exception: it is saved, since the budget belongs to the novel. */
export type RunOverrides = {
	engine?: string;
	model?: string;
	effort?: string;
	budgetUsd?: number;
	concurrency?: number;
};

/** What to run, with the options each command takes. */
export type RunRequest =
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
	/** The judge calls of an eval with `judge`, apart from the chapters; null when nothing is judged. */
	judge: JudgePlan | null;
	/** The first prompt the run would send, or null when it sends none. */
	prompt: { rawIndex: number; prefix: string; body: string } | null;
	/** Stale translated chapters the run keeps for free: their prompt is unchanged (ADR 0002). */
	restamped: number;
	/** Stale translated chapters among the jobs: their prompt changed, so they are bought again. */
	retranslated: number;
	/**
	 * sha256 of everything above plus the job list and the clearance
	 * generation. A start request carries it as `confirmed`, so a run whose
	 * jobs, cost, budget or prompt moved since the owner looked is refused.
	 */
	revision: string;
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
 * Checks the command's preconditions, throwing the same plain sentences as the
 * CLI always has, and saves a new budget once they hold. Nothing is sent and
 * no run is recorded until `run` is called.
 */
export function prepareRun(
	workspace: Workspace,
	engines: EngineProvider,
	request: RunRequest,
): PreparedRun {
	switch (request.command) {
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
 * Every read is in one store snapshot, and everything after the restamps
 * (judge calls, first prompt) comes from the step's projection of them.
 * Saves nothing, not even the budget or a restamp.
 */
export function planTranslate(
	workspace: Workspace,
	engines: EngineProvider,
	request: TranslateRequest,
): TranslatePlan {
	return workspace.store.snapshot(() => {
		const { choice, options } = translateSetup(workspace, request);
		const step = translateStep(workspace, engines, 0, { ...options, planOnly: true });
		const sent = step.jobs.filter((job) => !job.local);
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
			judge:
				request.command === "eval" && request.judge
					? planJudge(workspace, {
							choice,
							judge: judgeChoiceOf(workspace.config, engines, choice),
							step,
						})
					: null,
			prompt: firstPrompt(workspace, step, options),
			restamped: step.restamped.length,
			retranslated: step.retranslated.length,
		};
		const jobs = step.jobs.map((job) => [job.id, job.estimateUsd]);
		const revision = createHash("sha256")
			.update(JSON.stringify({ generation: step.generation, jobs, plan }))
			.digest("hex");
		return { ...plan, revision };
	});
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

/** Learns from the aligned pairs before the holdout. A new holdout is saved once the run records the split. */
function prepareLearn(
	workspace: Workspace,
	engines: EngineProvider,
	holdoutOverride: number | null,
): PreparedRun {
	const { config, store } = workspace;
	if (store.getAlignment().length === 0) {
		throw new Error("No alignment yet. Run `tsuzuki align` first.");
	}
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
 * optional judge on the fallback model when that engine is ready. With
 * `confirmed`, plans again first and throws `PlanChanged` unless the revision
 * is the same; the caller holds the novel's lock, so nothing moves between
 * this check and the run.
 */
function prepareTranslate(
	workspace: Workspace,
	engines: EngineProvider,
	request: TranslateRequest,
): PreparedRun {
	const { choice, options } = translateSetup(workspace, request);
	const concurrency = request.run.concurrency ?? workspace.config.concurrency;
	requireEngine(engines, choice, "translate");
	if (
		request.confirmed !== undefined &&
		planTranslate(workspace, engines, request).revision !== request.confirmed
	) {
		throw new PlanChanged();
	}
	const { budgetUsd } = request.run;
	if (budgetUsd !== undefined) workspace.saveConfig({ ...workspace.config, budgetUsd });
	const { command } = request;
	const judgeChoice = judgeChoiceOf(workspace.config, engines, choice);
	const judge = request.command === "eval" && request.judge;

	return {
		command,
		choice,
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
