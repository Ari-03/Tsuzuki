// The align stage: deterministic chapter pairing, manual overrides and the
// optional model check of weak groups (ARCHITECTURE section 4).

import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup, ChapterRange } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import type { EngineProvider, EngineResult } from "../engines/engine.ts";
import { alignChapters } from "../text/index.ts";
import { isSameReply, SAME_SCHEMA } from "./schemas.ts";
import {
	BudgetReached,
	engineFor,
	hasBlockedRaw,
	isPaired,
	LANGUAGE,
	rangeLabel,
	rangeText,
} from "./shared.ts";

/** Groups below this confidence are listed for review and checked by `--verify`. */
export const WEAK_CONFIDENCE = 0.6;
const MAX_VERIFIED = 30;
const VERIFIED_CONFIDENCE = 0.9;
const EXCERPT_CHARS = 600;

/** A hand-set group from `align --set raw:112=human:118-119`. */
export type AlignOverride = { raw: ChapterRange; human: ChapterRange };

/** What `align` needs beyond the workspace. `verify: null` makes no model calls. */
export type AlignOptions = {
	verify: { engines: EngineProvider; runId: number; signal: AbortSignal } | null;
	overrides: AlignOverride[];
};

/**
 * Aligns the imported chapters and saves the result. Overrides replace every
 * group they overlap and are marked `manual`. With `verify`, the cheap model
 * checks the weakest groups (at most 30) and the last paired group: a yes
 * marks a group `verified` with confidence at least 0.9; a no leaves it, and
 * it stays in `weak`. `firstUntranslatedRaw` is the raw chapter after the last
 * group that has a human side, where translation starts. A check the
 * budget cannot cover (BudgetReached from a `budgetGuard` provider) ends
 * verifying: the rest stay unchecked, counted in `unverified`, and the
 * alignment is still saved. A group with a raw chapter flagged for sexual
 * content with minors is never sent, checked again right before each call;
 * such groups are counted in `skipped` and stay as they are.
 */
export async function align(
	workspace: Workspace,
	options: AlignOptions,
): Promise<{
	groups: AlignmentGroup[];
	weak: AlignmentGroup[];
	firstUntranslatedRaw: number;
	unverified: number;
	skipped: number;
}> {
	const { store, config } = workspace;
	const engine = options.verify ? engineFor(options.verify.engines, config.cheap) : null;
	const counts = { raw: store.chapterCount("raw"), human: store.chapterCount("human") };
	let groups = alignChapters(store.listChapters("raw"), store.listChapters("human"));
	for (const override of options.overrides) {
		checkRange(override.raw, counts.raw, "raw");
		checkRange(override.human, counts.human, "human");
		groups = applyOverride(groups, override);
	}

	const rejected = new Set<AlignmentGroup>();
	let unverified = 0;
	let skipped = 0;
	if (options.verify && engine) {
		const { runId, signal } = options.verify;
		const paired = groups.filter(isPaired).filter((g) => g.method === "auto");
		const low = paired.filter((g) => g.confidence < WEAK_CONFIDENCE);
		const last = groups.filter(isPaired).at(-1);
		const candidates = new Set(last?.method === "auto" ? [...low, last] : low);
		const blocked = [...candidates].filter((g) => hasBlockedRaw(store, g.raw));
		skipped = blocked.length;
		const weakest = low
			.filter((g) => !blocked.includes(g))
			.sort((a, b) => a.confidence - b.confidence)
			.slice(0, MAX_VERIFIED);
		const toCheck = [
			...new Set(last?.method === "auto" && !blocked.includes(last) ? [...weakest, last] : weakest),
		];
		for (const [i, group] of toCheck.entries()) {
			// Rechecked per call: a concurrent translate or prepass may flag a chapter meanwhile.
			if (hasBlockedRaw(store, group.raw)) {
				skipped += 1;
				continue;
			}
			const result = await engine
				.complete(
					requestFor(config.cheap, {
						purpose: "align",
						prefix: verifyInstructions(LANGUAGE[config.book.sourceLang]),
						body: [
							excerpt(
								`Source chapters ${rangeLabel(group.raw)}`,
								rangeText(store, "raw", group.raw),
							),
							excerpt(
								`Translation chapters ${rangeLabel(group.human)}`,
								rangeText(store, "human", group.human),
							),
						].join("\n\n"),
						json: SAME_SCHEMA,
						maxOutputTokens: config.maxOutputTokens,
						cacheTtl: config.cacheTtl,
					}),
					signal,
				)
				.catch((error: unknown) => {
					if (error instanceof BudgetReached) return null;
					throw error;
				});
			if (result === null) {
				unverified = toCheck.length - i;
				break;
			}
			store.addLedger([ledgerEntry(result, { runId, purpose: "align", rawIndex: group.raw.from })]);
			if (sameEvents(result)) {
				const verified: AlignmentGroup = {
					...group,
					method: "verified",
					confidence: Math.max(group.confidence, VERIFIED_CONFIDENCE),
				};
				groups = groups.map((g) => (g === group ? verified : g));
			} else {
				rejected.add(group);
			}
		}
	}

	store.saveAlignment(groups);
	const weak = groups.filter(
		(g) => g.method === "auto" && (g.confidence < WEAK_CONFIDENCE || rejected.has(g)),
	);
	const lastRaw = Math.max(0, ...groups.filter(isPaired).map((g) => g.raw.to));
	return { groups, weak, firstUntranslatedRaw: lastRaw + 1, unverified, skipped };
}

// A reply that is not a clean `{ same }` counts as "not confirmed"; the call is already in the ledger.
function sameEvents(result: EngineResult): boolean {
	try {
		return parseJsonReply(result, isSameReply).same;
	} catch {
		return false;
	}
}

function checkRange(range: ChapterRange, count: number, side: string): void {
	if (!Number.isInteger(range.from) || !Number.isInteger(range.to)) {
		throw new Error(`Override ${side} range must be whole chapter numbers`);
	}
	if (range.from < 1 || range.to < range.from || range.to > count) {
		throw new Error(
			`Override ${side}:${range.from}-${range.to} is outside the ${count} ${side} chapters`,
		);
	}
}

const overlaps = (a: ChapterRange | null, b: ChapterRange) =>
	a !== null && a.from <= b.to && b.from <= a.to;

/** Replaces every group the override overlaps on either side with one manual group. */
function applyOverride(groups: AlignmentGroup[], override: AlignOverride): AlignmentGroup[] {
	const hit = (g: AlignmentGroup) =>
		overlaps(g.raw, override.raw) || overlaps(g.human, override.human);
	const manual: AlignmentGroup = { ...override, confidence: 1, method: "manual" };
	const kept = groups.filter((g) => !hit(g));
	const first = groups.findIndex(hit);
	// Groups before the first overlapped one are all kept, so `first` is the same position in `kept`.
	const at =
		first >= 0
			? first
			: kept.findIndex(
					(g) =>
						(g.raw !== null && g.raw.from > override.raw.to) ||
						(g.human !== null && g.human.from > override.human.to),
				);
	return at < 0 ? [...kept, manual] : [...kept.slice(0, at), manual, ...kept.slice(at)];
}

function verifyInstructions(language: string): string {
	return [
		`You check the alignment of a ${language} web novel with its English fan translation.`,
		"You get the beginning and the end of a run of source chapters and of a run of translated chapters.",
		"Answer `same: true` when both runs tell the same events from start to end, otherwise `same: false`.",
	].join("\n");
}

// The first and last 600 characters of a run of chapters, or all of it when short.
function excerpt(heading: string, text: string): string {
	const chars = [...text];
	if (chars.length <= 2 * EXCERPT_CHARS) return `${heading}:\n${text}`;
	const head = chars.slice(0, EXCERPT_CHARS).join("");
	const tail = chars.slice(-EXCERPT_CHARS).join("");
	return `${heading}, beginning:\n${head}\n\n${heading}, end:\n${tail}`;
}
