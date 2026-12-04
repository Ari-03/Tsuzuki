import type { Glossary, GlossaryEntry, GlossaryMatch, SourceLang } from "../core/types.ts";
import { stripRuby } from "./cjk.ts";
import { jaMatcher } from "./match-ja.ts";
import { koMatcher } from "./match-ko.ts";
import { zhMatcher } from "./match-zh.ts";

/** Per-language rules that the shared longest-first scanner applies. */
export type LangMatcher = {
	/** Forms with fewer characters never match unless the entry sets `allowShort`. */
	minLength: number;
	/** The text the scanner runs on. */
	prepare: (text: string) => string;
	/** Whether a form found at `text[start..end)` counts as a match. */
	accepts: (text: string, start: number, end: number) => boolean;
};

const MATCHERS: Record<SourceLang, LangMatcher> = { zh: zhMatcher, ko: koMatcher, ja: jaMatcher };

/**
 * Normalizes a source term into a glossary key: trim, NFC, then ruby removal (ja).
 * Korean particles are not stripped: that would shorten names like 김민아 to 김민.
 */
export function normalizeTerm(source: string, lang: SourceLang): string {
	const base = source.normalize("NFC").trim();
	switch (lang) {
		case "ja":
			return stripRuby(base).trim();
		case "ko":
		case "zh":
			return base;
	}
}

/**
 * Finds glossary entries in a chapter. Forms (source plus aliases) are tried
 * longest first at each position, left to right, and a match consumes its
 * span. Counts are summed per entry; sorted by count desc, then source.
 */
export function matchGlossary(text: string, glossary: Glossary): GlossaryMatch[] {
	const matcher = MATCHERS[glossary.sourceLang];
	const forms = glossary.entries
		.flatMap((entry) =>
			[...new Set([entry.source, ...entry.aliases].map((f) => f.normalize("NFC").trim()))]
				.map((form) => (glossary.sourceLang === "ja" ? stripRuby(form) : form))
				.filter((form) => form.length > 0)
				.filter((form) => entry.allowShort || [...form].length >= matcher.minLength)
				.map((form) => ({ form, entry })),
		)
		.sort((a, b) => b.form.length - a.form.length);
	// Bucket by first code unit so each position only tries forms that can start there.
	const byFirst = Map.groupBy(forms, ({ form }) => form[0]);

	const scanned = matcher.prepare(text.normalize("NFC"));
	const counts = new Map<GlossaryEntry, number>();
	let i = 0;
	while (i < scanned.length) {
		const hit = byFirst
			.get(scanned[i])
			?.find(
				({ form }) => scanned.startsWith(form, i) && matcher.accepts(scanned, i, i + form.length),
			);
		if (hit) {
			counts.set(hit.entry, (counts.get(hit.entry) ?? 0) + 1);
			i += hit.form.length;
		} else {
			i += 1;
		}
	}

	return [...counts]
		.map(([entry, count]) => ({ entry, count }))
		.sort(
			(a, b) =>
				b.count - a.count ||
				(a.entry.source < b.entry.source ? -1 : a.entry.source > b.entry.source ? 1 : 0),
		);
}
