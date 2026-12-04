// The align stage: deterministic chapter pairing, manual overrides and the
// optional model check of weak groups, run as a step through the run
// controller (ARCHITECTURE section 4).

import type { Job, Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup, ChapterRange } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import type { EngineProvider, EngineResult } from "../engines/engine.ts";
import { alignChapters } from "../text/index.ts";
import { contentCheck } from "./prepass.ts";
import { isSameReply, SAME_SCHEMA } from "./schemas.ts";
import {
	DEFAULT_LENGTH_RATIO,
	engineFor,
	estimateUsd,
	isClean,
	isPaired,
	isSendable,
	LANGUAGE,
	type Paired,
	rangeLabel,
	rangeText,
	requestCostUsd,
} from "./shared.ts";

/** Groups below this confidence are listed for review and checked by the pair check (`--verify`). */
export const WEAK_CONFIDENCE = 0.6;
const MAX_VERIFIED = 30;
const VERIFIED_CONFIDENCE = 0.9;
const EXCERPT_CHARS = 600;

/** A hand-set group from `align --set raw:112=human:118-119`. */
export type AlignOverride = { raw: ChapterRange; human: ChapterRange };

/** What `align` needs beyond the workspace. `reset` drops the saved manual and verified groups instead of keeping them. */
export type AlignOptions = { overrides: AlignOverride[]; reset?: boolean };

/**
 * The saved alignment, its weak groups (automatic, below 0.6 or answered "no"
 * by the pair check) and `firstUntranslatedRaw`, the raw chapter after the
 * last group that has a human side, where translation starts.
 */
export type AlignSummary = {
	groups: AlignmentGroup[];
	weak: AlignmentGroup[];
	firstUntranslatedRaw: number;
};

/**
 * Aligns the imported chapters and saves the result, free of charge. Saved
 * `manual` groups and the new overrides are resolved first, the new ones
 * winning where they overlap, so a dropped manual group gives its chapters
 * back to the automatic alignment; each winner then replaces every automatic
 * group it overlaps and is marked `manual`. A recomputed group with the same
 * ranges as a saved `verified` one stays verified, so the pair check does not
 * pay for it again. Changed ranges raise the generation as they are saved, so
 * a later pair check carries nothing learned through the old pairing.
 */
export function align(workspace: Workspace, options: AlignOptions): AlignSummary {
	const groups = alignGroups(workspace, options);
	workspace.store.saveAlignment(groups);
	return summarize(groups, new Set());
}

/** The groups `align` saves for `options`, computed without a write; `planAlign` hashes them. */
export function alignGroups(workspace: Workspace, options: AlignOptions): AlignmentGroup[] {
	const { store } = workspace;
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
	return groups.map((g) =>
		g.method === "auto"
			? (verifiedBefore.find((v) => sameRange(v.raw, g.raw) && sameRange(v.human, g.human)) ?? g)
			: g,
	);
}

// The summary of `groups`, where `rejected` holds the first raw chapter of each group the check said no to.
function summarize(groups: AlignmentGroup[], rejected: Set<number>): AlignSummary {
	const weak = groups.filter(
		(g) =>
			g.method === "auto" &&
			(g.confidence < WEAK_CONFIDENCE || (g.raw !== null && rejected.has(g.raw.from))),
	);
	const lastRaw = Math.max(0, ...groups.filter(isPaired).map((g) => g.raw.to));
	return { groups, weak, firstUntranslatedRaw: lastRaw + 1 };
}

/**
 * The pair check (`align --verify`) as a run step, over the alignment `align`
 * saved: the cheap model checks the weakest automatic groups (at most 30) and
 * the last paired group when it is automatic, one job each. A group a stored
 * note already blocks is no job and counts in `skipped`. A job first runs the
 * content check on the group's raw chapters without notes; a group that is
 * not sendable then (section 10) is never sent, is `blocked`, counts in
 * `skipped` and stays as it is. Otherwise it asks whether the excerpts tell
 * the same events: a yes saves the group `verified` with confidence at least
 * 0.9 (same ranges, so the generation does not move) and the job is `done`; a
 * no leaves it, and it stays weak in `summary()`, and the job is `flagged`. A
 * reply that is not a clean `{ same }` counts as a no. Every request carries
 * the generation read when the step is built, so the gate stops the run once
 * a refusal naming minors flags a chapter. Throws when the cheap engine is
 * unavailable. `groups` is the pairing to check, the saved one by default;
 * `planAlign` passes the one `align` would save.
 */
export function verifyStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	groups: AlignmentGroup[] = workspace.store.getAlignment(),
): Step<Job> & { skipped: number; summary: () => AlignSummary } {
	const { store, config } = workspace;
	const engine = engineFor(engines, config.cheap);
	const generation = store.clearance();
	const check = contentCheck(workspace, engine, runId, generation);
	// Known not sendable from notes already stored; unchecked groups stay candidates.
	const knownBlocked = (range: ChapterRange) =>
		store.listNotes(range).some((notes) => !isClean(notes));
	const paired = groups.filter(isPaired);
	const low = paired.filter((g) => g.method === "auto" && g.confidence < WEAK_CONFIDENCE);
	const last = paired.at(-1);
	const candidates = [...new Set(last?.method === "auto" ? [...low, last] : low)];
	const blocked = candidates.filter((g) => knownBlocked(g.raw));
	const weakest = low
		.filter((g) => !blocked.includes(g))
		.sort((a, b) => a.confidence - b.confidence)
		.slice(0, MAX_VERIFIED);
	const toCheck = [
		...new Set(last?.method === "auto" && !blocked.includes(last) ? [...weakest, last] : weakest),
	];
	let skipped = blocked.length;
	const rejected = new Set<number>();

	const requestOf = (group: Paired) =>
		requestFor(config.cheap, {
			purpose: "align",
			prefix: verifyInstructions(LANGUAGE[config.book.sourceLang]),
			body: [
				excerpt(`Source chapters ${rangeLabel(group.raw)}`, rangeText(store, "raw", group.raw)),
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
		});
	const charsOf = new Map(store.listChapters("raw").map((c) => [c.index, c.charCount]));
	const lengthRatio = workspace.loadLearned()?.lengthRatio ?? DEFAULT_LENGTH_RATIO;
	const jobs = toCheck.map((group) => {
		const checks = rangeOf(group.raw)
			.filter((index) => store.getNotes(index) === null)
			.reduce(
				(sum, index) =>
					sum +
					estimateUsd(config.cheap.model, {
						prefixChars: check.prefixChars,
						sourceChars: charsOf.get(index) ?? 0,
						lengthRatio,
					}),
				0,
			);
		return {
			id: `align:${group.raw.from}`,
			label: `raw ${rangeLabel(group.raw)} = human ${rangeLabel(group.human)}`,
			estimateUsd: checks + requestCostUsd(requestOf(group)),
			group,
		};
	});
	const groupOf = new Map(jobs.map((job) => [job.id, job.group]));

	return {
		jobs: jobs.map(({ group: _, ...job }) => job),
		primeFirst: false,
		get skipped() {
			return skipped;
		},
		summary: () => summarize(store.getAlignment(), rejected),
		worker: async (job, signal) => {
			const group = groupOf.get(job.id);
			if (!group) throw new Error(`Unknown align job ${job.id}`);
			const checked = await check.checkRange(group.raw, signal);
			// Read after the checks: a chapter may be flagged, refused, or flagged by a concurrent job.
			if (!isSendable(store, group.raw)) {
				skipped += 1;
				return { ...checked, mark: "blocked" };
			}
			const result = await engine.complete(requestOf(group), signal);
			store.addLedger([ledgerEntry(result, { runId, purpose: "align", rawIndex: group.raw.from })]);
			const spent = {
				costUsd: checked.costUsd + result.costUsd,
				costIsEstimate: checked.costIsEstimate || result.costIsEstimate,
			};
			if (!sameEvents(result)) {
				rejected.add(group.raw.from);
				return { ...spent, mark: "flagged" };
			}
			const verified: AlignmentGroup = {
				...group,
				method: "verified",
				confidence: Math.max(group.confidence, VERIFIED_CONFIDENCE),
			};
			// Same ranges, so this save only records the verified mark and raises nothing.
			const same = (g: AlignmentGroup) =>
				sameRange(g.raw, group.raw) && sameRange(g.human, group.human);
			store.saveAlignment(store.getAlignment().map((g) => (same(g) ? verified : g)));
			return { ...spent, mark: "done" };
		},
	};
}

const rangeOf = (range: ChapterRange) =>
	Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i);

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
