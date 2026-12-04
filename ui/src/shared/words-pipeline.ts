// The pipeline page's sentences (DESIGN sections 9 and 10): step names, why a
// button waits, the last run line, the start dialogs and the clearance card.
// Plain functions of the data, so components build none of these themselves.
// Imports are types only (and words.ts), so this file is safe in the browser.

import type { getNovel } from "../api/novel.ts";
import type { planLearnRun } from "../api/runs.ts";
import type { Activity, RunEnd } from "./events.ts";
import {
	blockedPlanText,
	commandName,
	modelText,
	plural,
	problemText,
	taskText,
	usd,
} from "./words.ts";

/** The pipeline as `getNovel` returns it. */
export type Pipeline = Awaited<ReturnType<typeof getNovel>>["pipeline"];

/** One step's id: import, align, learn, prepass, eval, translate or export. */
export type PipelineStepId = Pipeline["steps"][number]["id"];

/** Where a step stands: done, next, waiting, stale or optional. */
export type PipelineStepState = Pipeline["steps"][number]["state"];

/** The runs a start dialog can start. */
export type StartCommand = "learn" | "prepass" | "eval" | "translate";

/** Each step's name and what it does, in one short line for someone new to it. */
export const STEPS: Record<PipelineStepId, { name: string; about: string }> = {
	import: { name: "Import", about: "Bring in the raw novel and the fan translation." },
	align: { name: "Align", about: "Pair each raw chapter with its fan-translated chapter." },
	learn: { name: "Learn", about: "Learn names, terms and style from the paired chapters." },
	prepass: { name: "Prepass", about: "Write notes on each chapter and check what it contains." },
	eval: {
		name: "Eval",
		about: "Try a few chapters the fans already translated, to see quality and cost.",
	},
	translate: {
		name: "Translate",
		about: "Translate the chapters the fan translation never reached.",
	},
	export: { name: "Export", about: "Build the EPUB to read." },
};

/** A step's state as a short label. */
export const STATE_LABELS: Record<PipelineStepState, string> = {
	done: "Done",
	next: "Next",
	waiting: "Waiting",
	stale: "Out of date",
	optional: "Optional",
};

/** Why a step's start button waits for an earlier step. */
export const waitingText = (before: PipelineStepId) =>
	`Available once ${STEPS[before].name} is done.`;

/**
 * Why nothing can be started right now, or null when the novel is free:
 * something running here, or another program holding the novel.
 */
export function busyText(activity: Activity | null, heldElsewhere: boolean): string | null {
	if (activity?.kind === "run") {
		return `Wait until the ${activity.command} run ends, or stop it above.`;
	}
	if (activity?.kind === "task") {
		return `Wait a moment: ${taskText(activity.command).toLowerCase()}`;
	}
	if (heldElsewhere) return "Another program is using this novel. Wait until it is done.";
	return null;
}

/** Under the pipeline's heading when no step is left to do. */
export const ALL_DONE =
	"Every step is done. When more raw chapters are imported, the steps open again.";

// "3 chapters need" or "1 chapter needs".
const needText = (n: number) => `${plural(n, "chapter")} ${n === 1 ? "needs" : "need"}`;

/**
 * Under the pipeline's heading when no step is left to do but `n` chapters
 * were flagged by the checks or refused (Fable 5).
 */
export const allDoneAttentionText = (n: number) =>
	`Every step is done, but ${needText(n)} attention. See Translate below.`;

/** On the Translate step once nothing is pending, when `n` chapters were flagged or refused. */
export const attentionText = (n: number) => `Done, ${needText(n)} attention.`;

/** The link from the Translate step to the chapter table, filtered to the chapters Redo acts on. */
export const ATTENTION_LINKS = {
	flagged: "Show the flagged chapters",
	refused: "Show the refused chapters",
};

/** The label of a step's start button; `again` once the step has run before. */
export function startLabel(command: StartCommand, again: boolean): string {
	switch (command) {
		case "learn":
			return again ? "Learn again…" : "Learn…";
		case "prepass":
			return again ? "Run again…" : "Run the prepass…";
		case "eval":
			return again ? "Run again…" : "Run eval…";
		case "translate":
			return "Translate…";
	}
}

/** The heading of a start dialog. */
export const DIALOG_TITLES: Record<StartCommand, string> = {
	learn: "Learn",
	prepass: "Prepass",
	eval: "Eval",
	translate: "Translate",
};

/** The confirming button of a start dialog. */
export const START_BUTTONS: Record<StartCommand, string> = {
	learn: "Start learning",
	prepass: "Start the prepass",
	eval: "Start the eval",
	translate: "Start translating",
};

/** What a learn or prepass run does, before its dialog's numbers. */
export function aboutRun(command: "learn" | "prepass", chapters: number): string {
	return command === "learn"
		? "Learn reads the paired chapters and builds the glossary, the style guide and the character voices. The estimate below is the most it should cost; the panel shows the real cost while the run goes."
		: `The prepass writes short notes on ${plural(chapters, "chapter")} and checks each one for content that must never be sent. The cost is not known in advance; it shows in the panel while the run goes.`;
}

/** What a learn run would call and cost, as `planLearnRun` answers. */
export type LearnPlan = Awaited<ReturnType<typeof planLearnRun>>;

/**
 * One model a learn run calls, what for, how many calls at most and their
 * estimate (Fable 2): the cheap model reads every pair, the translate model
 * writes the style guide and the voices.
 */
export function learnModelText(model: LearnPlan["models"][number]): string {
	const work =
		model.role === "cheap" ? "checks and reads each pair" : "writes the style guide and the voices";
	return `${modelText(model.choice)} ${work}: at most ${plural(model.calls, "call")}, about ${usd(model.estimateUsd, false)}.`;
}

/** The learn dialog's total. */
export const learnTotalText = (plan: LearnPlan) =>
	`About ${usd(plan.estimateUsd, false)} in all. A reply already saved is not bought again.`;

/**
 * Before Start, when the holdout typed differs from the recorded one and
 * translated chapters would be set aside (Fable 3). Null when nothing is.
 */
export function holdoutChangeText(plan: LearnPlan): string | null {
	const change = plan.holdoutChange;
	if (change === null || change.chapters === 0) return null;
	const { chapters } = change;
	return `Keeping back a different number of chapters changes what is learned, so ${chapters === 1 ? "the translated chapter is" : `all ${plural(chapters, "translated chapter")} are`} set aside. Translating ${chapters === 1 ? "it" : "them"} again costs about ${usd(change.estimateUsd, false)}.`;
}

/** While the learn dialog works out the numbers for the holdout typed. */
export const LEARN_PLANNING = "Working out the cost…";

/** What an eval does, at the top of its dialog. */
export const ABOUT_EVAL =
	"The eval translates the held-out chapters without seeing the fan translation, then writes a report on quality and cost per chapter. It is optional and never blocks translating.";

/** The eval dialog's option to have a second model grade the result. */
export const JUDGE_LABEL = "Also have a second model grade each chapter";

/** The two retry options of the translate dialog, with their counts. */
export const retryFlaggedLabel = (n: number) =>
	`Also redo the ${plural(n, "chapter")} the checks flagged`;

/** The option to send refused chapters once more to another provider. */
export const retryRefusedLabel = (n: number) =>
	`Send the ${plural(n, "refused chapter")} once more to a provider that has not refused ${n === 1 ? "it" : "them"}`;

/** The spend at the top of the pipeline: "Spent $14.82 of $60.00", or "Spent $0.00, no budget". */
export function spentText(spend: {
	totalUsd: number;
	hasEstimate: boolean;
	budgetUsd: number | null;
}): string {
	const spent = `Spent ${usd(spend.totalUsd, spend.hasEstimate)}`;
	return spend.budgetUsd === null
		? `${spent}, no budget`
		: `${spent} of ${usd(spend.budgetUsd, false)}`;
}

/** A run's model, budget and spend so far, for the learn and prepass dialogs. */
export function moneyText(spend: { totalUsd: number; hasEstimate: boolean }): string {
	return `${usd(spend.totalUsd, spend.hasEstimate)} spent on this novel so far.`;
}

/** Under the budget field of the translate and eval dialogs. */
export const budgetHint = (spend: { totalUsd: number; hasEstimate: boolean }) =>
	`A cap on this novel's total spend. ${moneyText(spend)}`;

/** The budget line of a learn or prepass dialog, and of a translate plan that has a budget. */
export const budgetLine = (budgetUsd: number | null) =>
	budgetUsd === null
		? "No budget: this run can spend without a cap. Set one in Settings."
		: `The run pauses when this novel's spend reaches the budget of ${usd(budgetUsd, false)}.`;

/** The warning of a translate or eval dialog when no budget is set and none is entered. */
export const NO_BUDGET_TEXT = "No budget: this run can spend without a cap.";

/** Why an empty budget field is refused while a cap is set. */
export const KEEP_CAP_TEXT =
	"Enter an amount. To run with no cap, remove the budget in Settings first.";

/**
 * What a planned translate or eval run will send and cost, and the chapters
 * it records as blocked at no cost. A judged eval can have no chapter to
 * translate and still ask the judge; its calls have their own line
 * (`judgePlanText`). The budget has its own line too.
 */
export function planText(plan: {
	jobs: number;
	blocked: number;
	estimateUsd: number;
	judge?: { calls: number } | null;
}): string {
	if (plan.blocked > 0) {
		const sent =
			plan.jobs === 0
				? "Nothing is sent."
				: `Sends ${plural(plan.jobs, "chapter")}, estimated ${usd(plan.estimateUsd, false)}.`;
		return `${sent} ${blockedPlanText(plan.blocked)}`;
	}
	if (plan.jobs === 0 && (plan.judge?.calls ?? 0) > 0) {
		return "No chapter to translate: every one is already done.";
	}
	if (plan.jobs === 0) return "Nothing to send: every chapter in this range is already done.";
	return `Sends ${plural(plan.jobs, "chapter")}, estimated ${usd(plan.estimateUsd, false)}. A rough estimate until the first chapters finish.`;
}

/**
 * Under the plan line once translations were set aside: how many of them the
 * run keeps at no cost (`restamped`: the prompt it would send is the one they
 * were made with) and how many it buys again (`retranslated`, already in the
 * job count). Empty when there are none.
 */
export function restampLines(plan: { restamped: number; retranslated: number }): string[] {
	const lines: string[] = [];
	const { restamped: kept, retranslated: again } = plan;
	if (kept > 0) {
		const one = kept === 1;
		lines.push(
			`${plural(kept, "chapter")} translated before ${one ? "is" : "are"} kept as ${one ? "it is" : "they are"}, at no cost: what would be sent for ${one ? "it" : "them"} has not changed.`,
		);
	}
	if (again > 0) {
		const one = again === 1;
		lines.push(
			`${plural(again, "chapter")} translated before ${one ? "is" : "are"} translated again, because what would be sent for ${one ? "it" : "them"} changed. ${one ? "It is" : "They are"} in the count above.`,
		);
	}
	return lines;
}

/**
 * Why Start was refused: the plan the dialog showed is no longer what the
 * run would send (`PlanChanged` in src/app/runs.ts says the same). The dialog
 * plans again, so the owner sees the new numbers before starting.
 */
export const planChangedText =
	"What this run would send has changed since you confirmed it. Look at the numbers again, then start.";

/**
 * The clearance card's line for translated chapters that are set aside (not
 * released) until translate runs again, or null when there are none.
 */
export function setAsideText(chapters: number): string | null {
	if (chapters === 0) return null;
	const one = chapters === 1;
	return `${plural(chapters, "translated chapter")} ${one ? "is" : "are"} set aside until Translate runs again. ${one ? "Its" : "Their"} text is not shown or put in the EPUB until then.`;
}

/** The dialog's warning for chapters left out because they have no current notes. */
export function needsPrepassText(n: number): string | null {
	if (n === 0) return null;
	return `${plural(n, "chapter")} ${n === 1 ? "has" : "have"} no current notes and will be skipped. Run the prepass first to include ${n === 1 ? "it" : "them"}.`;
}

/** The run's notice for chapters it skipped because they have no current notes. */
export function skippedForNotesText(n: number): string {
	return `${plural(n, "chapter")} ${n === 1 ? "has" : "have"} no current notes and ${n === 1 ? "was" : "were"} skipped. Run the prepass, then this step again, to include ${n === 1 ? "it" : "them"}.`;
}

/** The disclosure that shows the first prompt of a planned run. */
export const PROMPT_LABEL = "Show the prompt for the first chapter";

/** Checks the chapter fields of the translate dialog; null when they are fine. */
export function rangeProblem(from: number, to: number, last: number): string | null {
	if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) {
		return "Enter whole chapter numbers, from 1 up.";
	}
	if (from > to) return "The first chapter must come before the last one.";
	if (to > last) return `The book has ${plural(last, "raw chapter")}.`;
	return null;
}

/** The learn dialog's field: how many aligned pairs the eval keeps for itself. */
export const HOLDOUT_LABEL = "Chapters kept back to test quality";

/**
 * The holdout the learn dialog starts with: the novel's setting, lowered so
 * at least one of the `pairs` aligned pairs is left to learn from.
 */
export const defaultHoldout = (configured: number, pairs: number) =>
	Math.max(0, Math.min(configured, pairs - 1));

/** Under the holdout field: what kept-back chapters are for, and how many can be. */
export function holdoutHint(pairs: number): string {
	const most = Math.max(0, pairs - 1);
	if (most === 0) {
		return "With only one pair of chapters, all of it is needed to learn from, so none can be kept back to test quality.";
	}
	return `Learn leaves these paired chapters out, so the eval can test quality on chapters the fans already translated. Keep back from 0 to ${most}: at least one of the ${plural(pairs, "pair")} must be left to learn from.`;
}

/** Why the holdout field is refused, or null when learn can use it. */
export function holdoutProblem(holdout: number | null, pairs: number): string | null {
	const most = Math.max(0, pairs - 1);
	if (holdout !== null && holdout >= 0 && holdout <= most) return null;
	return most === 0
		? "Enter 0: the only pair of chapters is needed to learn from."
		: `Enter a whole number from 0 to ${most}, so at least one pair of chapters is left to learn from.`;
}

/** Why the "at most" field of the translate dialog is refused. */
export const LIMIT_PROBLEM = "Enter a whole number of chapters, or leave it empty for no limit.";

/** "09:41" in local time, or null for a time that does not parse. */
export function clock(iso: string | null): string | null {
	if (iso === null) return null;
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return null;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The last run's record; `didNotFinish` when the server stopped while it ran. */
export type LastRun = NonNullable<Pipeline["lastRun"]>;

/**
 * The line under the pipeline about the last run, and a warning when calls may
 * have been billed without being counted. `end` is the live end event of the
 * same run, when the page has it, for how many chapters a stop cut off.
 * `timeOf` formats the times; the page leaves them out until it runs in the
 * browser, so the server's time zone never shows. With `clearance` open, a
 * paused run is left to the clearance card's steps.
 */
export function lastRunText(
	run: LastRun,
	options: {
		end?: RunEnd | null;
		timeOf?: (iso: string | null) => string | null;
		clearance?: boolean;
	} = {},
): { text: string; warn: string | null } {
	const { end = null, timeOf = clock, clearance = false } = options;
	const name = `${commandName(run.command)} run ${run.id}`;
	const at = (iso: string | null) => {
		const time = timeOf(iso);
		return time === null ? "" : ` at ${time}`;
	};
	if (run.didNotFinish) {
		return {
			text: `Last run: ${name}, started${at(run.startedAt)}, did not finish. Tsuzuki was closed while it ran.`,
			warn: "Chapters that were in progress then may still be billed by the provider, and that cost is not in the spend shown here. Start the step again to continue from the saved chapters.",
		};
	}
	switch (run.outcome) {
		case null:
			return { text: `${name} is going now. It started${at(run.startedAt)}.`, warn: null };
		case "finished":
			return { text: `Last run: ${name}, finished${at(run.endedAt)}.`, warn: null };
		case "stopped": {
			const cut = end?.runId === run.id && end.outcome === "stopped" ? end.snapshot.aborted : 0;
			return {
				text: `Last run: ${name}, stopped${at(run.endedAt)}.`,
				warn:
					cut === 0
						? null
						: `${plural(cut, "chapter")} ${cut === 1 ? "was" : "were"} cut off and may still be billed.`,
			};
		}
		case "paused":
			return {
				text: `Last run: ${name}, paused${at(run.endedAt)}.${clearance ? " The steps above continue it." : " Start the step again to continue."}`,
				warn: null,
			};
		default:
			// "error": a failure or an aborted check; the end card has the details.
			return { text: `Last run: ${name}, ended early${at(run.endedAt)}.`, warn: null };
	}
}

/** The clearance card's heading: translation is paused only once it had begun. */
export const clearanceTitle = (translationBegun: boolean) =>
	translationBegun ? "Translation is paused" : "What was learned is set aside";

/** The clearance card's three steps, in order. */
export const CLEARANCE_STEPS = [
	{
		command: "learn",
		label: "Rebuild what was learned",
		about: "Learns again from the safe chapters. Saved answers are reused.",
	},
	{
		command: "prepass",
		label: "Refresh the chapter notes",
		about: "Writes the chapter notes again on top of the rebuilt glossary.",
	},
	{
		command: "translate",
		label: "Continue translating",
		about: "Picks up where translation stopped, without the blocked chapters.",
	},
] as const satisfies readonly { command: StartCommand; label: string; about: string }[];

/** Under a clearance step that waits for the one before it. */
export const CLEARANCE_WAITING = "Opens once the step before it is done.";

/**
 * A clearance step held back by a page the pipeline needs first: the link's
 * label, and why. After a changed reimport this is the Alignment page.
 */
export function clearancePageFirst(step: "import" | "align"): { label: string; about: string } {
	return step === "align"
		? {
				label: "Pair the chapters again",
				about:
					"The chapters were imported again, so their pairing was cleared. Check it on the Alignment page first; then this step opens.",
			}
		: {
				label: "Import the chapters",
				about:
					"Both the raw novel and the fan translation must be imported before anything can be rebuilt.",
			};
}

/** The banner for a novel folder used with the fake engine while real providers are on. */
export const FAKE_FOLDER_TEXT =
	"This novel was used with the fake engine, so its content checks are made up. Real providers refuse to work on it. Start a new novel to translate for real.";

const STEP_OF: Record<string, string> = {
	init: "New novel",
	import: "Import",
	align: "Align",
	learn: "Learn",
	prepass: "Prepass",
	eval: "Eval",
	translate: "Translate",
	export: "Export",
};

// Sentences from the shared code that name a terminal command or a path on
// disk, in page words: refusals, the run's notices and its closing lines.
const REWRITES: [RegExp, (match: RegExpExecArray) => string][] = [
	[
		/^Both sides must be imported first\./,
		() => "Import both the raw novel and the fan translation first.",
	],
	[
		/^Warning: (\d+) chapters in range have no current prepass notes and were skipped/,
		(m) => skippedForNotesText(Number(m[1])),
	],
	[/^Report: /, () => "The report is on the Eval page."],
	[/^EPUB: /, () => "The EPUB was updated. The Export page has it."],
	[
		/^Glossary: (\d+) entries in /,
		(m) =>
			`The glossary now has ${plural(Number(m[1]), "entry", "entries")}, listed on the Glossary page.`,
	],
	[
		/^The glossary was rebuilt because (.*?)\. Entries with "origin": "manual" were kept/,
		(m) => `The glossary was rebuilt because ${m[1]}. Terms you set by hand were kept.`,
	],
	[/^No glossary yet\./, () => "Nothing is learned yet. Run Learn first."],
	[/^Nothing learned yet\./, () => "Nothing is learned yet. Run Learn first."],
	[
		/^(?:No alignment yet|No aligned chapter pairs|The human chapters are not aligned)\./,
		() => "The chapters are not paired yet. Pair them on the Alignment page first.",
	],
	[
		/^What was learned is out of date: (.*)\. Run "tsuzuki learn", then "tsuzuki prepass"\.$/,
		(m) => `What was learned is out of date: ${m[1]}. Run Learn, then Prepass.`,
	],
	[/^No holdout recorded/, () => "Run Learn first. It picks the chapters the eval uses."],
	[/^This novel folder was used with TSUZUKI_ENGINE=fake/, () => FAKE_FOLDER_TEXT],
	[
		/^Engine (\S+) is unavailable \((.*?)\)\. (.*?) Or point the/,
		(m) =>
			`${m[1]} is not ready (${m[2]}). In the terminal: ${m[3]} Then close Tsuzuki and start it again.`,
	],
];

/**
 * A sentence from the shared code as the page shows it: a terminal command it
 * names becomes the page's step, and a path on disk gives way to the page
 * that shows the file. Used for refusals, run notices and a run's closing lines.
 */
export function pageWords(text: string): string {
	for (const [pattern, rewrite] of REWRITES) {
		const match = pattern.exec(text);
		if (match) return rewrite(match);
	}
	return text.replace(
		/[`"]tsuzuki (\w+)[^`"]*[`"]/g,
		(whole, command: string) => STEP_OF[command] ?? whole,
	);
}

/** The sentence to show when a run cannot start or be planned, in page words. */
export function startProblemText(error: unknown): string {
	return pageWords(problemText(error));
}
