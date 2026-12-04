// The align stage: deterministic chapter pairing, manual overrides and the
// optional model check of weak groups (ARCHITECTURE section 4).

import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup, ChapterRange } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import { EngineError, type EngineProvider, type EngineResult } from "../engines/engine.ts";
import { alignChapters } from "../text/index.ts";
import { contentCheck } from "./prepass.ts";
import { isSameReply, SAME_SCHEMA } from "./schemas.ts";
import {
	BudgetReached,
	engineFor,
	isClean,
	isPaired,
	isSendable,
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

/**
 * What `align` needs beyond the workspace. `verify: null` makes no model calls.
 * `reset` drops the saved manual and verified groups instead of keeping them.
 */
export type AlignOptions = {
	verify: { engines: EngineProvider; runId: number; signal: AbortSignal } | null;
	overrides: AlignOverride[];
	reset?: boolean;
};

/**
 * Aligns the imported chapters and saves the result. Saved `manual` groups
 * and the new overrides are resolved first, the new ones winning where they
 * overlap, so a dropped manual group gives its chapters back to the automatic
 * alignment; each winner then replaces every automatic group it overlaps and
 * is marked `manual`. A
 * recomputed group with the same ranges as a saved `verified` one stays
 * verified, so `--verify` does not pay for it again. The alignment is saved
 * before `verify` builds anything to send, so changed ranges raise the
 * generation first and the checks carry nothing learned through the old
 * pairing; the verified marks are saved after. With `verify`, the cheap model
 * checks the weakest groups (at most 30) and the last paired group: a yes
 * marks a group `verified` with confidence at least 0.9; a no leaves it, and
 * it stays in `weak`. `firstUntranslatedRaw` is the raw chapter after the last
 * group that has a human side, where translation starts. A check the
 * budget cannot cover (BudgetReached from a `budgetGuard` provider) ends
 * verifying: the rest stay unchecked, counted in `unverified`, and the
 * alignment is still saved; so does a `clearance-changed` error, which
 * follows a refusal naming minors (the gate flagged that group's raw
 * chapters); `stoppedBy` is the error that ended it. Before its call, a group's raw chapters without notes get the
 * content check; a group that is not sendable then (section 10) is never
 * sent, is counted in `skipped` and stays as it is.
 */
export async function align(
	workspace: Workspace,
	options: AlignOptions,
): Promise<{
	groups: AlignmentGroup[];
	weak: AlignmentGroup[];
	firstUntranslatedRaw: number;
	unverified: number;
	stoppedBy: BudgetReached | EngineError | null;
	skipped: number;
}> {
	const { store, config } = workspace;
	const engine = options.verify ? engineFor(options.verify.engines, config.cheap) : null;
	const counts = { raw: store.chapterCount("raw"), human: store.chapterCount("human") };
	// A reimport clears the saved alignment, so saved groups always fit the current chapters.
	const saved = options.reset ? [] : store.getAlignment();
	for (const override of options.overrides) {
		checkRange(override.raw, counts.raw, "raw");
		checkRange(override.human, counts.human, "human");
	}
	// Later overrides drop the earlier ones they overlap; the winners never overlap each other.
	let winners: AlignOverride[] = [];
	const manual = saved.filter((g) => g.method === "manual").filter(isPaired);
	for (const override of [...manual, ...options.overrides]) {
		winners = [
			...winners.filter(
				(w) => !overlaps(w.raw, override.raw) && !overlaps(w.human, override.human),
			),
			{ raw: override.raw, human: override.human },
		];
	}
	let groups = alignChapters(store.listChapters("raw"), store.listChapters("human"));
	for (const override of winners) groups = applyOverride(groups, override);
	const verifiedBefore = saved.filter((g) => g.method === "verified");
	groups = groups.map((g) =>
		g.method === "auto"
			? (verifiedBefore.find((v) => sameRange(v.raw, g.raw) && sameRange(v.human, g.human)) ?? g)
			: g,
	);

	// Changed ranges are committed (raising the generation) before anything is built to send,
	// so nothing learned through the old pairing goes out with a verify call.
	store.saveAlignment(groups);
	const rejected = new Set<AlignmentGroup>();
	let unverified = 0;
	let stoppedBy: BudgetReached | EngineError | null = null;
	let skipped = 0;
	if (options.verify && engine) {
		const { runId, signal } = options.verify;
		const generation = store.clearance();
		const check = contentCheck(workspace, engine, runId, generation);
		// Known not sendable from notes already stored; unchecked groups stay candidates.
		const knownBlocked = (range: ChapterRange) =>
			store.listNotes(range).some((notes) => !isClean(notes));
		const paired = groups.filter(isPaired).filter((g) => g.method === "auto");
		const low = paired.filter((g) => g.confidence < WEAK_CONFIDENCE);
		const last = groups.filter(isPaired).at(-1);
		const candidates = new Set(last?.method === "auto" ? [...low, last] : low);
		const blocked = [...candidates].filter((g) => knownBlocked(g.raw));
		skipped = blocked.length;
		const weakest = low
			.filter((g) => !blocked.includes(g))
			.sort((a, b) => a.confidence - b.confidence)
			.slice(0, MAX_VERIFIED);
		const toCheck = [
			...new Set(last?.method === "auto" && !blocked.includes(last) ? [...weakest, last] : weakest),
		];
		for (const [i, group] of toCheck.entries()) {
			let result: EngineResult;
			try {
				await check.checkRange(group.raw, signal);
				// Read after the checks: a chapter may be flagged, refused, or flagged by a concurrent job.
				if (!isSendable(store, group.raw)) {
					skipped += 1;
					continue;
				}
				result = await engine.complete(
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
						generation,
						// The human excerpt is cleared by the whole raw range, so it is all a subject.
						subjects: [group.raw],
					}),
					signal,
				);
			} catch (error) {
				// A minors refusal raised the generation: nothing more is sent, the alignment is saved.
				const stopped =
					error instanceof BudgetReached ||
					(error instanceof EngineError && error.kind === "clearance-changed");
				if (!stopped) throw error;
				stoppedBy = error;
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
		// Same ranges, so this save only records the verified marks and raises nothing.
		store.saveAlignment(groups);
	}

	const weak = groups.filter(
		(g) => g.method === "auto" && (g.confidence < WEAK_CONFIDENCE || rejected.has(g)),
	);
	const lastRaw = Math.max(0, ...groups.filter(isPaired).map((g) => g.raw.to));
	return { groups, weak, firstUntranslatedRaw: lastRaw + 1, unverified, stoppedBy, skipped };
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

const sameRange = (a: ChapterRange | null, b: ChapterRange | null) =>
	a === null || b === null ? a === b : a.from === b.from && a.to === b.to;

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
