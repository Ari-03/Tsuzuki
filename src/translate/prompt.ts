// Prompt layout from ARCHITECTURE section 5. The prefix is byte-identical for
// every chapter of a run and sits before the cache breakpoint; everything that
// varies per chapter goes in the body.

import { createHash } from "node:crypto";
import type {
	Chapter,
	ChapterPrompt,
	GlossaryEntry,
	Learned,
	NovelConfig,
	QcFinding,
	SourceLang,
} from "../core/types.ts";
import { basisOf, type ClearedNotes, chapterBasis, joinBasis } from "../knowledge/index.ts";
import { matchGlossary } from "../text/index.ts";

const LANGUAGE: Record<SourceLang, string> = { zh: "Chinese", ko: "Korean", ja: "Japanese" };

/** Heading of the body section that holds the chapter itself. */
export const CHAPTER_HEADING = "## Chapter to translate";

// Code-unit order, so the result never depends on the machine's locale.
const bySource = (a: GlossaryEntry, b: GlossaryEntry) =>
	a.source < b.source ? -1 : a.source > b.source ? 1 : 0;

const glossaryLine = (e: GlossaryEntry) => `${e.source} → ${e.rendering} (${e.type}, ${e.gender})`;

const section = (heading: string, content: string) => `## ${heading}\n\n${content.trim()}`;

/** The `coreGlossarySize` entries seen in the most chapters (ties by source), sorted by source. */
export function coreGlossary(learned: Learned, config: NovelConfig): GlossaryEntry[] {
	return learned.glossary.entries
		.toSorted((a, b) => b.chapterCount - a.chapterCount || bySource(a, b))
		.slice(0, config.context.coreGlossarySize)
		.sort(bySource);
}

/** The cached prefix: instructions, style guide, examples, voices and the core glossary. */
export function buildPrefix(
	learned: Learned,
	config: NovelConfig,
): { prefix: string; prefixHash: string } {
	const lang = LANGUAGE[config.book.sourceLang];
	const instructions = [
		`You are continuing an English fan translation of a ${lang} web novel. Translate the chapter you are given from ${lang} into English.`,
		"",
		"Output only the translated chapter, as markdown:",
		'- The first line is "# " followed by the chapter title in English.',
		"- One English paragraph per source paragraph, with one blank line between paragraphs.",
		"- Use the glossary renderings exactly as given.",
		"- Text written as base[reading] is ruby: translate the base; the reading is a pronunciation hint.",
		"- No translator's notes, no summaries, and nothing omitted.",
	].join("\n");
	const examples = learned.examples
		.map(
			(e, i) =>
				`### Example ${i + 1} (chapter ${e.rawIndex})\n\nSource:\n\n${e.source.trim()}\n\nTranslation:\n\n${e.translation.trim()}`,
		)
		.join("\n\n");
	const voices = learned.voices.map((v) => `- ${v.name} (${v.source}): ${v.voice.trim()}`);
	const core = coreGlossary(learned, config).map(glossaryLine);
	const sections = [
		instructions,
		section("Style guide", learned.styleGuide || "(none)"),
		section("Example passages", examples || "(none)"),
		section("Character voices", voices.join("\n") || "(none)"),
		section("Core glossary", core.join("\n") || "(none)"),
	];
	const prefix = `${sections.join("\n\n")}\n`;
	return { prefix, prefixHash: createHash("sha256").update(prefix).digest("hex") };
}

/**
 * Everything that goes into one chapter's prompt. `summaries` are the previous
 * chapters' notes, only those whose basis is cleared (`contextOf`).
 */
export type ChapterPromptInput = {
	prefix: string;
	prefixHash: string;
	learned: Learned;
	config: NovelConfig;
	chapter: Chapter;
	previous: Chapter | null;
	summaries: ClearedNotes[];
	/**
	 * Findings of the last attempt, for `--retry-flagged` (`retryFindingsOf`).
	 * Empty otherwise. A glossary-missing finding is repeated only for an entry
	 * this prompt matches with that same rendering, so the note never contradicts
	 * the glossary it is sent with.
	 */
	retryFindings: QcFinding[];
};

/**
 * The per-chapter prompt: matched glossary entries not in the core, the story
 * so far, the end of the previous raw chapter, the chapter, and for a retry the
 * problems of the last attempt. Empty sections are left out, and so is a
 * glossary finding for a rendering `learned` no longer has. `basis` joins
 * the chapter, the previous chapter when its tail is sent, the summaries'
 * bases and those of everything `learned` puts in the prefix or the body.
 */
export function buildChapterPrompt(input: ChapterPromptInput): ChapterPrompt {
	const { learned, config, chapter, previous } = input;
	const matched = matchGlossary(chapter.text, learned.glossary);
	const coreEntries = coreGlossary(learned, config);
	const core = new Set(coreEntries.map((e) => e.source));
	const extra = matched
		.map((m) => m.entry)
		.filter((e) => !core.has(e.source))
		.sort(bySource);
	const notes = input.summaries
		.filter((n) => n.rawIndex < chapter.index)
		.toSorted((a, b) => a.rawIndex - b.rawIndex);
	const summaries = notes.map((n) => `Chapter ${n.rawIndex}: ${n.summary.trim()}`);
	const retryFindings = input.retryFindings.filter(
		(f) =>
			f.check !== "glossary-missing" ||
			matched.some(({ entry }) => entry.source === f.source && entry.rendering === f.expected),
	);
	const tailChars = config.context.tailChars;
	const tail = previous && tailChars > 0 ? [...previous.text].slice(-tailChars).join("") : "";
	const sections = [
		extra.length > 0 && section("Glossary for this chapter", extra.map(glossaryLine).join("\n")),
		summaries.length > 0 && section("Story so far", summaries.join("\n")),
		tail.trim().length > 0 && section("End of the previous chapter", tail),
		`${CHAPTER_HEADING}\n\n${chapter.title}\n\n${chapter.text.trim()}`,
		retryFindings.length > 0 &&
			section(
				"The last attempt had these problems",
				retryFindings.map((f) => `- ${describeFinding(f)}`).join("\n"),
			),
	].filter((s) => typeof s === "string");
	return {
		rawIndex: chapter.index,
		prefix: input.prefix,
		prefixHash: input.prefixHash,
		body: `${sections.join("\n\n")}\n`,
		matched,
		basis: joinBasis(
			chapterBasis(chapter.index),
			previous && tail.trim().length > 0 ? chapterBasis(previous.index) : [],
			...notes.map((n) => n.basis),
			...[...coreEntries, ...extra].map(basisOf),
			learned.styleGuide && learned.styleBasis ? learned.styleBasis : [],
			...learned.examples.map((e) => [e.raw]),
			...learned.voices.map((v) => v.basis),
		),
	};
}

/** One QC finding in plain words, for the retry note and the eval report. */
export function describeFinding(finding: QcFinding): string {
	switch (finding.check) {
		case "glossary-missing":
			return `${finding.source} should be rendered as "${finding.expected}" but was not`;
		case "paragraph-ratio":
			return `paragraph count ratio ${finding.ratio.toFixed(2)} is outside ${finding.min}–${finding.max}`;
		case "length-ratio":
			return `length ratio ${finding.ratio.toFixed(2)} is outside ${finding.min.toFixed(2)}–${finding.max.toFixed(2)}`;
		case "leftover-cjk":
			return `untranslated text left in the output: ${finding.samples.join(", ")}`;
		case "refusal-text":
			return `the output was a refusal: "${finding.excerpt}"`;
		case "truncated":
			return "the output was cut off before the end of the chapter";
		case "empty":
			return "the output was empty";
	}
}
