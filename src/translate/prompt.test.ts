import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type NovelConfig, type SourceLang } from "../core/types.ts";
import type { ClearedNotes } from "../knowledge/index.ts";
import { buildChapterPrompt, buildPrefix } from "./index.ts";
import { learnedFor, rawChapter, TERMS } from "./test-book.ts";

const configFor = (sourceLang: SourceLang): NovelConfig => ({
	book: { title: "Test Book", author: null, sourceLang },
	...DEFAULT_CONFIG,
	context: { summaries: 2, tailChars: 20, coreGlossarySize: 1 },
});

const notes = (rawIndex: number): ClearedNotes => ({
	rawIndex,
	summary: `Summary of chapter ${rawIndex}.`,
	terms: [],
	contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: false },
	model: "claude-haiku-5-5",
	basis: [],
});

describe.each(["zh", "ko", "ja"] as const)("%s", (lang) => {
	const learned = learnedFor(lang);
	const config = configFor(lang);
	const [core, matched, unmatched] = TERMS[lang];
	const prompt = (index: number) => {
		const { prefix, prefixHash } = buildPrefix(learned, config);
		return buildChapterPrompt({
			prefix,
			prefixHash,
			learned,
			config,
			chapter: rawChapter(lang, index),
			previous: rawChapter(lang, index - 1),
			summaries: [notes(index - 2), notes(index - 1)],
			retryFindings: [],
		});
	};

	test("the prefix is byte-identical across chapters and calls", () => {
		const first = buildPrefix(learned, config);
		expect(buildPrefix(learned, config)).toEqual(first);
		const a = prompt(4);
		const b = prompt(5);
		expect(a.prefix).toBe(first.prefix);
		expect(b.prefix).toBe(first.prefix);
		expect(a.prefixHash).toBe(b.prefixHash);
		expect(a.body).not.toBe(b.body);
	});

	test("the prefix holds the style guide, examples, voices and core glossary", () => {
		const { prefix } = buildPrefix(learned, config);
		expect(prefix).toContain(learned.styleGuide);
		expect(prefix).toContain(learned.examples[0]?.source ?? "missing");
		expect(prefix).toContain(learned.voices[0]?.voice ?? "missing");
		expect(prefix).toContain(`${core[0]} → ${core[1]} (character, unknown)`);
		expect(prefix).not.toContain(`${matched[0]} → `);
	});

	test("the body holds the chapter, the previous tail and summaries, and only matched non-core entries", () => {
		const { body, matched: found } = prompt(4);
		const chapter = rawChapter(lang, 4);
		const previous = rawChapter(lang, 3);
		expect(body).toContain(chapter.text);
		expect(body).toContain(chapter.title);
		expect(body).toContain([...previous.text].slice(-20).join(""));
		expect(body).not.toContain(previous.text);
		expect(body).toContain("Chapter 2: Summary of chapter 2.");
		expect(body).toContain("Chapter 3: Summary of chapter 3.");
		expect(body).toContain(`${matched[0]} → ${matched[1]}`);
		expect(body).not.toContain(`${core[0]} → `);
		expect(body).not.toContain(`${unmatched[0]} → `);
		expect(found.map((m) => m.entry.source).sort()).toEqual([core[0], matched[0]].sort());
	});
});

test("Japanese ruby stays as base[reading] in the body", () => {
	const learned = learnedFor("ja");
	const config = configFor("ja");
	const { prefix, prefixHash } = buildPrefix(learned, config);
	const { body } = buildChapterPrompt({
		prefix,
		prefixHash,
		learned,
		config,
		chapter: rawChapter("ja", 2),
		previous: null,
		summaries: [],
		retryFindings: [{ severity: "flag", check: "leftover-cjk", samples: ["強敵"] }],
	});
	expect(body).toContain("強敵[とも]");
	expect(body).not.toContain("End of the previous chapter");
	expect(body).toContain("The last attempt had these problems");
});
