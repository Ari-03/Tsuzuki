// Merging per-chapter term observations into the glossary (ARCHITECTURE section 4, learn step 2).

import type { Basis, Glossary, GlossaryEntry, Term } from "../core/types.ts";
import { KOREAN_PARTICLES, normalizeTerm } from "../text/index.ts";
import { joinBasis } from "./shared.ts";

/**
 * One term as a model reported it for one raw chapter (the vote), with the
 * raw chapters the report was derived from: the aligned group for learn, the
 * notes' basis for the prepass.
 */
export type TermObservation = { term: Term; rawIndex: number; basis: Basis };

const LOCK_MIN_CHAPTERS = 2;
const LOCK_MIN_SHARE = 0.8;

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Merges observations into `existing`, pure and deterministic. Terms are
 * grouped by normalized source form (an observation of an existing entry's
 * alias counts for that entry); each chapter votes once per rendering and the
 * most voted rendering wins. With origin `human` an entry is locked when seen
 * in at least 2 chapters with at least 80% of the votes; otherwise, and always
 * for `prepass`, it is provisional. `note` lists every rendering seen when
 * there was more than one. A Korean form that is another known form plus a
 * particle, with the same rendering (철수가 next to 철수), counts for that
 * form. An existing entry for the longer form is dropped only when it is a
 * provisional prepass entry with that same rendering, so a human or manual
 * entry, or one that means someone else (김민아 "Kim Mina"), stays; a form is
 * never shortened to one nobody observed (김민아 stays).
 *
 * Existing entries that are locked or manual are never changed, and prepass
 * never changes a human entry. Other existing entries are recomputed from the
 * observations, keeping their hand-set fields. With origin `prepass`,
 * `observations` is the whole current set, and a provisional prepass entry is
 * rebuilt from it alone: its saved aliases and rendering neither route nor
 * fold an observation into it and are not kept, and an entry none of them
 * names (its chapters were flagged since, say) is dropped. An entry's basis
 * joins its observations' bases with that of the entry it was recomputed from
 * (whose aliases it keeps); a rebuilt prepass entry has only its observations'.
 * Entries come out sorted by source.
 */
export function mergeTerms(
	observations: TermObservation[],
	existing: Glossary,
	origin: "human" | "prepass",
): Glossary {
	const lang = existing.sourceLang;
	const normalize = (form: string) => normalizeTerm(form, lang);
	const bySource = new Map(existing.entries.map((entry) => [entry.source, entry]));
	// A prepass merge rebuilds provisional prepass entries from `observations` only, so
	// what they took from chapters since flagged (aliases, renderings) shapes nothing.
	const rebuilt = (entry: GlossaryEntry) =>
		origin === "prepass" && entry.origin === "prepass" && entry.status === "provisional";
	const standing = existing.entries.filter((entry) => !rebuilt(entry));
	const aliasOwner = new Map<string, string>();
	for (const entry of standing) {
		for (const alias of entry.aliases) aliasOwner.set(normalize(alias), entry.source);
	}

	// Renderings seen per form, so a particle-suffixed form folds only into a known form.
	const renderings = new Map<string, Set<string>>();
	const know = (form: string, rendering: string) =>
		renderings.set(form, (renderings.get(form) ?? new Set()).add(rendering));
	for (const entry of standing) know(entry.source, entry.rendering);
	for (const { term } of observations) know(normalize(term.source), term.rendering.trim());
	const stemOf = (form: string, rendering: string) => {
		if (lang !== "ko") return form;
		const particle = KOREAN_PARTICLES.find(
			(p) =>
				form.length > p.length &&
				form.endsWith(p) &&
				renderings.get(form.slice(0, -p.length))?.has(rendering),
		);
		return particle ? form.slice(0, -particle.length) : form;
	};

	const groups = new Map<string, TermObservation[]>();
	// Renderings of particle forms folded into a shorter form; a prepass entry left for one is stale.
	const folded = new Map<string, Set<string>>();
	const ordered = [...observations].sort((a, b) => a.rawIndex - b.rawIndex);
	for (const observation of ordered) {
		const rendering = observation.term.rendering.trim();
		const normalized = normalize(observation.term.source);
		const form = stemOf(normalized, rendering);
		if (form.length === 0 || rendering.length === 0) continue;
		if (form !== normalized) {
			folded.set(normalized, (folded.get(normalized) ?? new Set()).add(rendering));
		}
		const key = bySource.has(form) ? form : (aliasOwner.get(form) ?? form);
		groups.set(key, [...(groups.get(key) ?? []), observation]);
	}

	const kept = (current: GlossaryEntry | undefined) =>
		current !== undefined &&
		(current.status === "locked" ||
			current.origin === "manual" ||
			(origin === "prepass" && current.origin === "human"));
	const entries = new Map(bySource);
	for (const [form, foldedRenderings] of folded) {
		const stale = bySource.get(form);
		if (
			!groups.has(form) &&
			stale?.origin === "prepass" &&
			stale.status === "provisional" &&
			foldedRenderings.has(stale.rendering)
		) {
			entries.delete(form);
		}
	}
	for (const [source, entry] of bySource) {
		if (rebuilt(entry) && !groups.has(source)) entries.delete(source);
	}
	for (const [source, group] of groups) {
		const current = bySource.get(source);
		if (kept(current)) continue;
		// A rebuilt entry keeps only its hand-set fields, not the aliases it was seen with.
		const base =
			current && rebuilt(current) ? { ...current, aliases: [], basis: [] } : (current ?? null);
		entries.set(source, buildEntry(source, group, origin, base, normalize));
	}

	return {
		...existing,
		entries: [...entries.values()].sort((a, b) => byString(a.source, b.source)),
	};
}

function buildEntry(
	source: string,
	group: TermObservation[],
	origin: "human" | "prepass",
	current: GlossaryEntry | null,
	normalize: (form: string) => string,
): GlossaryEntry {
	// One vote per chapter per rendering.
	const voters = new Map<string, Set<number>>();
	for (const { term, rawIndex } of group) {
		const rendering = term.rendering.trim();
		voters.set(rendering, (voters.get(rendering) ?? new Set()).add(rawIndex));
	}
	const firstOf = (rendering: string) => Math.min(...(voters.get(rendering) ?? []));
	const tally = [...voters]
		.map(([rendering, chapters]) => ({ rendering, votes: chapters.size }))
		.sort(
			(a, b) =>
				b.votes - a.votes ||
				firstOf(a.rendering) - firstOf(b.rendering) ||
				byString(a.rendering, b.rendering),
		);
	const winner = tally[0]?.rendering ?? "";
	const totalVotes = tally.reduce((sum, t) => sum + t.votes, 0);
	const chapters = new Set(group.map((o) => o.rawIndex));
	const locked =
		origin === "human" &&
		chapters.size >= LOCK_MIN_CHAPTERS &&
		(tally[0]?.votes ?? 0) / totalVotes >= LOCK_MIN_SHARE;

	const winning = group.filter((o) => o.term.rendering.trim() === winner).map((o) => o.term);
	const aliases = new Set([
		...(current?.aliases ?? []),
		...group.flatMap((o) => [o.term.source, ...o.term.aliases].map(normalize)),
	]);
	aliases.delete(source);
	aliases.delete("");

	return {
		source,
		rendering: winner,
		type: mostCommon(winning.map((t) => t.type)) ?? "other",
		gender: mostCommon(winning.map((t) => t.gender).filter((g) => g !== "unknown")) ?? "unknown",
		aliases: [...aliases].sort(byString),
		status: locked ? "locked" : "provisional",
		origin,
		basis: joinBasis(current ? current.basis : [], ...group.map((o) => o.basis)),
		acceptedRenderings: current?.acceptedRenderings ?? [],
		reading: current?.reading ?? null,
		allowShort: current?.allowShort ?? false,
		chapterCount: chapters.size,
		firstSeen: Math.min(...chapters),
		note:
			tally.length > 1
				? `Renderings seen (chapters): ${tally.map((t) => `${t.rendering} (${t.votes})`).join(", ")}`
				: null,
	};
}

// The most frequent value; ties go to the one seen first.
function mostCommon<T>(values: T[]): T | undefined {
	const counts = new Map<T, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	let best: T | undefined;
	let bestCount = 0;
	for (const [value, count] of counts) {
		if (count > bestCount) {
			best = value;
			bestCount = count;
		}
	}
	return best;
}
