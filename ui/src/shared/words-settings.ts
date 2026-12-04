// The settings page's sentences (DESIGN section 9, "Settings"). Keys are only
// ever named, never shown: the page says which provider is ready and what to
// type in the terminal for one that is not. Browser-safe: type imports only.

import type { EngineId, Purpose } from "../../../src/core/types.ts";
import type { TaskCommand } from "./events.ts";
import { usd } from "./words.ts";

/** The providers the settings page lists, by engine, with the owner's name for each. */
export const PROVIDER_NAMES: Partial<Record<EngineId, string>> = {
	"claude-api": "Claude",
	"openai-api": "OpenAI",
};

/** The three model blocks of a novel, in the order the page shows them. */
export const MODEL_BLOCKS = ["translate", "cheap", "fallback"] as const;

/** One of the novel's model blocks. */
export type ModelBlock = (typeof MODEL_BLOCKS)[number];

/** Each block's name and what it is used for. */
export const BLOCK_TEXT: Record<ModelBlock, { name: string; hint: string }> = {
	translate: {
		name: "Translate",
		hint: "Translates the chapters, runs the eval and writes the style guide.",
	},
	cheap: {
		name: "Notes and terms",
		hint: "A cheaper model for chapter notes and for finding names and terms.",
	},
	fallback: {
		name: "Backup after a refusal",
		hint: "Gets one try at a chapter the translate model declined.",
	},
};

/** What the backup model's "none" option says. */
export const NO_BACKUP = "No backup";

/** Which blocks of the novel use an engine, for the provider list. */
export type EngineUse = Partial<Record<ModelBlock, boolean>>;

// "a", "a and b", "a, b and c".
const list = (items: string[]) =>
	items.length <= 1
		? (items[0] ?? "")
		: `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

const USE_WORDS: Record<ModelBlock, string> = {
	translate: "translating",
	cheap: "chapter notes",
	fallback: "the backup after a refusal",
};

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/**
 * A provider's line on the settings page: ready, or unavailable with the
 * reason, the setup sentence, how a new key is picked up, and what the
 * novel cannot do meanwhile.
 */
export function providerText(
	engine: { available: boolean; reason: string | null; setup: string },
	use: EngineUse,
): { state: string; detail: string | null } {
	const uses = MODEL_BLOCKS.filter((block) => use[block]);
	const usedFor =
		uses.length === 0
			? "This novel does not use it."
			: `This novel uses it for ${list(uses.map((block) => USE_WORDS[block]))}.`;
	if (engine.available) return { state: "Ready", detail: usedFor };
	const meanwhile =
		uses.length === 0
			? ""
			: use.translate || use.cheap
				? " The steps that use it cannot start until it is ready."
				: " Until it is ready, chapters the translate model declines are not tried again.";
	return {
		state: "Unavailable",
		detail: `${sentence(engine.reason ?? "It is not set up")} ${sentence(engine.setup)} Do this in the terminal you start Tsuzuki from, then quit Tsuzuki with Ctrl-C and start it again with \`tsuzuki ui\`. ${usedFor}${meanwhile}`,
	};
}

/** Under the provider list: where keys live. */
export const KEYS_NOTE =
	"Keys never pass through this page. Tsuzuki reads them from the terminal it was started in, and nothing here can show or change them.";

/** What each purpose of spend is called on the page. */
export const PURPOSE_NAMES: Record<Purpose, string> = {
	align: "Pairing checks",
	learn: "Learn",
	prepass: "Chapter notes",
	translate: "Translate",
	eval: "Eval",
	"eval-judge": "Eval grading",
};

/** The spend total, with `~` when part of it is an estimate. */
export const spentText = (totalUsd: number, estimate: boolean) =>
	`${usd(totalUsd, estimate)} spent so far`;

/** The note under the spend list when nothing was spent. */
export const NO_SPEND = "Nothing spent yet.";

/** Why Save waits while the novel is busy in this window. */
export function busyText(
	activity: { kind: "run" } | { kind: "task"; command: TaskCommand } | null,
): string | null {
	if (activity === null) return null;
	if (activity.kind === "run") {
		return "A run is going, so settings cannot be saved now. Change its budget and chapters at once in the run panel above; save the rest when it ends.";
	}
	return "Tsuzuki is busy with another change to this novel. Save when it is done.";
}

/** The budget field's hint. */
export const BUDGET_FIELD_HINT = "Dollars for this novel in total, across every step.";

/** The budget checkbox. */
export const NO_CAP = "No cap";

/** When "No cap" is off and the field is empty. */
export const BUDGET_MISSING = "Enter the budget in dollars, or tick No cap.";

/** The chapters-at-once field's hint. */
export const CONCURRENCY_HINT =
	"How many chapters are sent at the same time. More finishes sooner.";

/** When chapters at once is not a whole number in range. */
export const CONCURRENCY_ERROR = "Chapters at once is a whole number from 1 to 64.";

/** After a save. */
export const SAVED = "Saved.";

/** The server line at the bottom of the page. */
export function serverText(facts: { bun: string; pricesAsOf: string; fake: boolean }): string {
	const engine = facts.fake ? " It is using the fake engine, so nothing is really spent." : "";
	return `Running on bun ${facts.bun}. Prices were checked on ${facts.pricesAsOf}.${engine}`;
}
