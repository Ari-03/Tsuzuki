// Every owner-facing sentence of the web UI's frame (DESIGN sections 9 and 10),
// as plain functions of the data. Components show these and never build such a
// sentence themselves. No sentence names a CLI command: the owner may never
// have opened a terminal. Imports here are types only, so this file is safe in
// the browser.

import type { JobOutcome, LockStatus, NovelProvider } from "../../../src/app/index.ts";
import type { PauseReason, RunSnapshot } from "../../../src/core/run.ts";
import type { SourceLang } from "../../../src/core/types.ts";
import type { RunEnd, TaskCommand } from "./events.ts";

/** Why a chapter is never sent: the two reasons the store records. */
export type BlockReason = "minors-in-sexual-content" | "content-check-refused";

/** A heading and the sentences under it, for the explanations shown in place of a chapter. */
export type Explanation = { title: string; body: string };

/** A whole number with thousands separators. */
export const count = (n: number) => n.toLocaleString("en-US");

/** `n` and the noun, singular or plural: "1 chapter", "3 chapters". */
export const plural = (n: number, one: string, many = `${one}s`) =>
	`${count(n)} ${n === 1 ? one : many}`;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// "a", "a and b", "a, b and c".
const list = (items: string[]) =>
	items.length <= 1
		? (items[0] ?? "")
		: `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/**
 * Dollars as the CLI prints them: cents from $1 up, more digits below. A `~`
 * in front means part of the amount is an estimate. Every caller says which,
 * so no amount drops the marker by leaving the flag out.
 */
export function usd(value: number, estimate: boolean): string {
	const abs = Math.abs(value);
	const digits = abs >= 1 || abs === 0 ? 2 : abs >= 0.01 ? 3 : 4;
	const amount = value.toLocaleString("en-US", {
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	});
	return `${estimate ? "~" : ""}$${amount}`;
}

/**
 * A plan's chapters that a run saves as blocked without a call, since their
 * content check blocks them (`TranslatePlan.blocked`). Empty when there are none.
 */
export function blockedPlanText(blocked: number): string {
	if (blocked === 0) return "";
	const one = blocked === 1;
	return `${plural(blocked, "chapter")} ${one ? "is" : "are"} recorded as blocked at no cost: the content check blocks ${one ? "it" : "them"}, so nothing is sent.`;
}

/** The languages a novel can be in, by name. */
export const LANGUAGES: Record<SourceLang, string> = {
	zh: "Chinese",
	ko: "Korean",
	ja: "Japanese",
};

/** A language code's name, or the code itself for one Tsuzuki does not know. */
export const languageName = (lang: string) =>
	Object.entries(LANGUAGES).find(([code]) => code === lang)?.[1] ?? lang;

/** The provider choices of "New novel", in words. */
export const PROVIDER_CHOICES: Record<NovelProvider, string> = {
	claude: "Claude, with OpenAI as the backup when Claude declines a chapter",
	openai: "OpenAI, with Claude as the backup when OpenAI declines a chapter",
};

/** The banner every page shows while the server runs on the fake engine. */
export const FAKE_ENGINE_TEXT = "Fake engine: made-up text at $0. Use a throwaway novel folder.";

/** What one job of `command` is called: learn and the pair check work on pairs, the rest on chapters. */
const unitOf = (command: string) =>
	command === "learn" || command === "align" ? "pair" : "chapter";

/** A command's name as a heading, as the pipeline names its steps: "Translate", "Import". */
export const commandName = (command: string) => capitalize(command);

/** What a task is doing while it holds the novel, as one short line. */
export function taskText(command: TaskCommand): string {
	switch (command) {
		case "import":
			return "Importing the files.";
		case "align":
			return "Pairing the chapters.";
		case "export":
			return "Building the EPUB.";
		case "settings":
			return "Saving the settings.";
		case "glossary":
			return "Saving the glossary.";
	}
}

// What an engine error that pauses a run means, and what to do about it.
function engineTrouble(error: string, message: string): string {
	switch (error) {
		case "credit-exhausted":
			return `Paused: the provider says the account is out of credit (${message}). Top up, then resume. If it pauses again, stop and start the run again.`;
		case "spend-limit":
			return `Paused: the provider's spend limit is reached (${message}). Raise the limit in your account with the provider, then resume.`;
		case "auth":
			return `Paused: the provider did not accept the sign-in (${message}). Check the key or sign in to the provider again, then stop and start the run again.`;
		case "clearance-changed":
			return `Paused: ${message}. What Tsuzuki learned before that is set aside, so it has to be rebuilt before this can go on. The pipeline page shows the steps.`;
		default:
			return `Paused: the provider had a problem (${message}). Resume to try again.`;
	}
}

/**
 * Why a run paused, in plain words, and what the owner can do. Starts with
 * "Paused". `hasEstimate` marks the spend of a budget pause with `~`.
 */
export function pauseText(reason: PauseReason, command = "translate", hasEstimate = false): string {
	switch (reason.kind) {
		case "user":
			return "Paused. Everything that was in progress is saved. Resume when you are ready.";
		case "budget":
			return `Paused: the budget is reached (${usd(reason.spentUsd, hasEstimate)} spent of ${usd(reason.budgetUsd, false)}). Raise it to continue.`;
		case "engine":
			return engineTrouble(reason.error, reason.message);
		case "failures":
			return `Paused: ${plural(reason.consecutive, unitOf(command))} failed in a row. The last error was: ${reason.lastMessage}. Resume to try again, or stop.`;
	}
}

/**
 * Where a run is, as a short phrase: "Running, 4 chapters in progress", or
 * "Finishing" while the controller says the step's paid finishing calls go
 * (`snapshot.finishing`: learn's style and voices, the eval judge).
 */
export function stateText(snapshot: RunSnapshot, command = "translate"): string {
	const unit = unitOf(command);
	const { inFlight } = snapshot;
	switch (snapshot.state.kind) {
		case "idle":
			return "Starting";
		case "running":
			if (snapshot.finishing) return "Finishing";
			return inFlight > 0 ? `Running, ${plural(inFlight, unit)} in progress` : "Running";
		case "draining":
			if (snapshot.finishing && inFlight === 0) return "Finishing";
			return inFlight > 0
				? `Pausing: ${plural(inFlight, unit)} ${inFlight === 1 ? "is" : "are"} finishing`
				: "Pausing";
		case "paused":
			return "Paused";
		case "stopping":
			return "Stopping";
		case "stopped":
			return "Stopped";
		case "finished":
			return "Finished";
	}
}

/** Jobs whose result is saved; failed and cut-off ones stay to do. */
export const savedOf = (snapshot: RunSnapshot) =>
	snapshot.done + snapshot.flagged + snapshot.refused + snapshot.blocked;

/** The outcome counts of a run as one line: "3 flagged, 0 refused, 0 blocked, 1 failed". */
export function countsText(snapshot: RunSnapshot): string {
	const parts = [
		`${count(snapshot.flagged)} flagged`,
		`${count(snapshot.refused)} refused`,
		`${count(snapshot.blocked)} blocked`,
		`${count(snapshot.failed)} failed`,
	];
	if (snapshot.aborted > 0) parts.push(`${count(snapshot.aborted)} cut off`);
	return parts.join(", ");
}

/** One line of the run panel's latest list: what happened to a chapter. */
export function jobText(result: JobOutcome): string {
	if (result.kind === "failed") return `failed: ${result.message}`;
	switch (result.mark) {
		case "done":
			return `done, ${usd(result.costUsd, result.costIsEstimate)}`;
		case "flagged":
			return `flagged by the checks, ${usd(result.costUsd, result.costIsEstimate)}`;
		case "refused":
			return "declined by the provider";
		case "blocked":
			return "blocked, never sent";
	}
}

/** The end card's badge: how a run ended, in one word. */
export const END_LABELS: Record<RunEnd["outcome"], string> = {
	finished: "Finished",
	stopped: "Stopped",
	paused: "Paused",
	done: "Done",
	error: "Failed",
};

/** How a run or task ended, in a sentence or two, for the end card. */
export function endText(end: RunEnd): string {
	const name = commandName(end.command);
	const unit = unitOf(end.command);
	switch (end.outcome) {
		case "done":
			return `${name} finished.`;
		case "error":
			return `${name} stopped because of an error: ${end.message}`;
		case "finished": {
			const n = savedOf(end.snapshot);
			const saved =
				n === 0
					? `${name} finished. Everything was already done, so nothing new was sent.`
					: `${name} finished. ${plural(n, unit)} saved.`;
			const failed = end.failures.length;
			return failed === 0
				? saved
				: `${saved} ${plural(failed, unit)} failed and will be tried again the next time this step runs.`;
		}
		case "stopped": {
			const { aborted } = end.snapshot;
			return aborted === 0
				? `Stopped. Everything finished before the stop is saved.`
				: `Stopped. ${plural(aborted, unit)} ${aborted === 1 ? "was" : "were"} cut off; the provider may still bill ${aborted === 1 ? "it" : "them"}.`;
		}
		case "paused":
			if (end.reason.kind === "engine" && end.reason.error === "clearance-changed") {
				return `${name} is paused: ${end.reason.message}. What Tsuzuki learned before that is set aside and has to be rebuilt first. The pipeline page shows the steps.`;
			}
			return `${name} paused while Tsuzuki was closing. Everything finished is saved. Start the step again to continue.`;
	}
}

/** The reader's explanation for a chapter that is never sent (DESIGN section 10). */
export function blockedText(reason: BlockReason): Explanation {
	const title = "Not translated.";
	switch (reason) {
		case "minors-in-sexual-content":
			return {
				title,
				body: "The content check found sexual content involving minors in this chapter. Tsuzuki never sends such a chapter to any model, and no setting changes that. The EPUB has a one-line placeholder here so the chapter order stays right.",
			};
		case "content-check-refused":
			return {
				title,
				body: "The model refused to check this chapter, so Tsuzuki cannot tell whether it is safe to send. It is treated as blocked and is never sent.",
			};
	}
}

/**
 * The reader's explanation for a chapter a provider declined. `sendTo` are
 * the set-up providers that have not declined it; the button is offered only then.
 */
export function refusedText(view: { refusedBy: string[]; sendTo: string[] }): Explanation {
	const who = view.refusedBy.length > 0 ? list(view.refusedBy) : "The provider";
	const next =
		view.sendTo.length > 0
			? "You can send it once to a provider that has not refused it yet."
			: "No other provider that has not refused it is set up, so it stays untranslated for now.";
	return {
		title: "Not translated.",
		body: `${who} declined this chapter. This is the provider's content policy, not a Tsuzuki rule. ${next}`,
	};
}

/** The label of the button that sends a declined chapter to `engine`. */
export const sendToLabel = (engine: string) => `Send to ${engine}…`;

/** The line above a flagged chapter's problems. */
export function flaggedText(problems: number): string {
	return problems === 0
		? "Translated, but the automatic checks flagged it."
		: `Translated, but the automatic checks found ${plural(problems, "problem")}.`;
}

/** The clearance card's opening: what happened, and why what was learned is set aside. */
export type StaleExplanation = { cause: string; detail: string };

const CHAPTERS = /^raw (chapters?) ([\d, ]+)$/;

// "raw chapter 3" or "raw chapters 3, 5" as the subject of a sentence, and whether it is plural.
function chaptersOf(text: string): { subject: string; many: boolean } | null {
	const match = CHAPTERS.exec(text);
	if (!match) return null;
	return { subject: `Raw ${match[1]} ${match[2]}`, many: match[1] === "chapters" };
}

/**
 * The clearance card's text for the store's reason (ARCHITECTURE section 10),
 * so the card says what happened whatever caused it.
 */
export function staleText(reason: string): StaleExplanation {
	const generic =
		"What Tsuzuki learned was built before this change, so it is set aside and nothing built from it is sent. Rebuilding reuses saved answers where it can.";
	const unsafe = (many: boolean) =>
		`Tsuzuki had already learned names and notes from the book while ${many ? "those chapters" : "that chapter"} counted as clean. To be safe, everything learned before now is set aside and nothing built from it is sent. Rebuilding replays saved answers, so it costs little or nothing.`;
	const never = (many: boolean) => `${many ? "They" : "It"} will not be sent or translated.`;

	const minors = /^(.*) (?:was|were) flagged for sexual content involving minors$/.exec(reason);
	const minorsOf = minors?.[1] ? chaptersOf(minors[1]) : null;
	if (minorsOf) {
		const verb = minorsOf.many ? "were" : "was";
		return {
			cause: `${minorsOf.subject} ${verb} flagged for sexual content involving minors. ${never(minorsOf.many)}`,
			detail: unsafe(minorsOf.many),
		};
	}
	const refused = /^the content check of (.*) was refused$/.exec(reason);
	const refusedOf = refused?.[1] ? chaptersOf(refused[1]) : null;
	if (refusedOf) {
		const subject = refusedOf.subject.charAt(0).toLowerCase() + refusedOf.subject.slice(1);
		return {
			cause: `The content check of ${subject} was refused, so Tsuzuki cannot tell whether ${refusedOf.many ? "they are" : "it is"} safe. ${never(refusedOf.many)}`,
			detail: unsafe(refusedOf.many),
		};
	}
	switch (reason) {
		case "raw chapters were reimported with changed text":
			return { cause: "Raw chapters were imported again with changed text.", detail: generic };
		case "human chapters were reimported with changed text":
			return {
				cause: "Fan-translated chapters were imported again with changed text.",
				detail: generic,
			};
		case "the alignment changed":
			return {
				cause: "The pairing of raw and fan-translated chapters changed.",
				detail: generic,
			};
		case "the holdout changed":
			return { cause: "The chapters held out for the eval changed.", detail: generic };
		case "this novel folder was last used by an older Tsuzuki":
			return {
				cause: "This novel folder was last used by an older version of Tsuzuki.",
				detail: generic,
			};
		case "raw chapters with the same text as a blocked chapter were flagged":
			return {
				cause:
					"Raw chapters with the same text as a blocked chapter were flagged too. They will not be sent or translated.",
				detail: unsafe(true),
			};
		default:
			return { cause: `${capitalize(reason)}.`, detail: generic };
	}
}

// "09:10" in the server's local time, or null for a time that does not parse.
function clock(iso: string): string | null {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return null;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * The banner for a novel another process is using, or null when nobody else
 * holds it (no lock, a dead process's lock, or this server's own). The start
 * time is a clock time in the reader's zone, so only a page already running in
 * the browser asks for it (`withTime`); the server render leaves it out.
 */
export function lockText(lock: LockStatus | null, withTime = false): string | null {
	if (!lock?.alive || lock.own) return null;
	const time = withTime ? clock(lock.startedAt) : null;
	const since = time ? `, started ${time}` : "";
	const web = /^(.*) from the web UI$/.exec(lock.command);
	const what = web
		? `Another Tsuzuki window (${web[1]}${since}) is using this novel.`
		: lock.command
			? `A terminal command (${lock.command}${since}) is using this novel.`
			: "A terminal command is using this novel.";
	return `${what} You can read everything here. Starting anything has to wait until it is done.`;
}

/** How far the translation of a novel is, for its library card. */
export function progressText(translate: { translated: number; total: number }): string {
	return `${count(translate.translated)} of ${plural(translate.total, "chapter")} translated`;
}

/** What a library card says before anything is translated, or null once the novel is under way. */
export function notStartedText(chapters: { raw: number; human: number }): string | null {
	if (chapters.raw === 0) return "Not started: import the raw novel.";
	if (chapters.human === 0) return "Not started: import the fan translation.";
	return null;
}

/** Spend against the budget: "$14.82 of $60.00", or "$0.00, no budget". */
export function spendText(spend: {
	totalUsd: number;
	hasEstimate: boolean;
	budgetUsd: number | null;
}): string {
	const spent = usd(spend.totalUsd, spend.hasEstimate);
	return spend.budgetUsd === null
		? `${spent} spent, no budget`
		: `${spent} of ${usd(spend.budgetUsd, false)}`;
}

// A zod failure arrives as its issues in JSON; anything else carries its own sentence.
function issueMessage(text: string): string | null {
	try {
		const issues: unknown = JSON.parse(text);
		if (!Array.isArray(issues)) return null;
		const first: unknown = issues[0];
		return typeof first === "object" &&
			first !== null &&
			"message" in first &&
			typeof first.message === "string"
			? first.message
			: null;
	} catch {
		return null;
	}
}

/** A novel name with no novel folder behind it in the library: the server's refusal and the 404 page. */
export const noNovelText = (id: string) => `There is no novel "${id}" in the library folder.`;

/** The sentence to show for a failed server call: the server's own words, never a stack. */
export function problemText(error: unknown): string {
	const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	if (text === "") return "Something went wrong. Try again.";
	return issueMessage(text) ?? text;
}

/** The model a run uses: "claude-sonnet-5-5 on claude-api, medium effort". */
export function modelText(choice: { engine: string; model: string; effort: string }): string {
	return `${choice.model} on ${choice.engine}, ${choice.effort} effort`;
}

type Route = { route: { engine: string; model: string; effort: string }[]; chapters: number };

// One route: its first model, then each one asked after a refusal.
const routeText = ({ route }: Route) =>
	route
		.map((choice, i) => (i === 0 ? modelText(choice) : `${modelText(choice)} after a refusal`))
		.join(", then ");

/**
 * Where a planned run sends its chapters (`TranslatePlan.routes`, built from
 * the engines usable now), as the phrase after "Sends 3 chapters": "with
 * <model>, then <fallback> after a refusal", or each route with its chapters
 * when they differ. Empty when nothing is sent.
 */
export function routesText(routes: Route[]): string {
	const [only] = routes;
	if (!only) return "";
	if (routes.length === 1) return `with ${routeText(only)}`;
	return `with ${routes.map((r) => `${routeText(r)} for ${plural(r.chapters, "chapter")}`).join("; ")}`;
}

/** How much of the prompt came from the provider's cache, or a dash before the first answer. */
export const cacheText = (share: number | null) =>
	share === null ? "–" : `${Math.round(share * 100)}%`;

/** How far a run is: "12 of 30 chapters". */
export function progressOf(snapshot: RunSnapshot, command: string): string {
	return `${count(savedOf(snapshot))} of ${plural(snapshot.total, unitOf(command))}`;
}

/** What one feed line is about: "Chapter 412", or the job's own label (learn's pairs). */
export const feedLabel = (label: string, rawIndex: number | null) =>
	rawIndex === null ? label : `Chapter ${count(rawIndex)}`;

/**
 * The question before Stop cuts off paid work in progress: jobs in flight, or
 * the step's finishing calls (`snapshot.finishing`). Null when nothing is in
 * progress, so Stop needs no confirmation.
 */
export function stopConfirmText(snapshot: RunSnapshot, command = "translate"): string | null {
	const { inFlight } = snapshot;
	if (snapshot.finishing) {
		return "The run's last paid calls are in progress. Stopping cuts them off, and the provider may still bill them. Everything already saved stays saved.";
	}
	if (inFlight === 0) return null;
	const one = inFlight === 1;
	return `${plural(inFlight, unitOf(command))} ${one ? "is" : "are"} in progress. Stopping cuts ${one ? "it" : "them"} off, and the provider may still bill ${one ? "it" : "them"}. Everything already saved stays saved.`;
}

/** Under the budget field of the run panel. */
export const BUDGET_HINT = "Dollars for this novel in total. Leave it empty for no cap.";

/**
 * Reads the budget field: a dollar amount, or null for no cap. Returns an
 * error sentence for anything else.
 */
export function parseBudget(text: string): { budgetUsd: number | null } | { error: string } {
	const trimmed = text.trim().replace(/^\$/, "");
	if (trimmed === "") return { budgetUsd: null };
	const value = Number(trimmed);
	return Number.isFinite(value) && value >= 0
		? { budgetUsd: value }
		: { error: "Enter an amount in dollars, like 60, or leave it empty for no cap." };
}
