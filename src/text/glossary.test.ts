import { describe, expect, test } from "bun:test";
import type { Glossary, GlossaryEntry, SourceLang } from "../core/types.ts";
import { matchGlossary, normalizeTerm, stripKoreanParticle } from "./index.ts";

function entry(source: string, extra: Partial<GlossaryEntry> = {}): GlossaryEntry {
	return {
		source,
		rendering: source,
		type: "character",
		gender: "unknown",
		aliases: [],
		status: "locked",
		origin: "human",
		acceptedRenderings: [],
		reading: null,
		allowShort: false,
		chapterCount: 1,
		firstSeen: 1,
		note: null,
		...extra,
	};
}

function glossary(sourceLang: SourceLang, entries: GlossaryEntry[]): Glossary {
	return { version: 1, sourceLang, entries };
}

function counts(text: string, g: Glossary) {
	return matchGlossary(text, g).map((m) => [m.entry.source, m.count]);
}

describe("Korean", () => {
	const g = glossary("ko", [entry("철수")]);
	test("matches with particles", () => {
		for (const word of ["철수가", "철수는", "철수의", "철수에게"]) {
			expect(counts(`그때 ${word} 웃었다.`, g)).toEqual([["철수", 1]]);
		}
		expect(counts("철수.", g)).toEqual([["철수", 1]]);
	});
	test("rejects non-particle suffixes and mid-word hits", () => {
		expect(counts("철수레 왔다", g)).toEqual([]);
		expect(counts("김철수가 왔다", g)).toEqual([]);
	});
	test("stripKoreanParticle", () => {
		expect(stripKoreanParticle("영희는")).toBe("영희");
		expect(stripKoreanParticle("철수에게")).toBe("철수");
		expect(stripKoreanParticle("나는")).toBe("나는");
		expect(normalizeTerm(" 영희는 ", "ko")).toBe("영희");
	});
});

describe("Chinese", () => {
	test("longest form first consumes the span", () => {
		const g = glossary("zh", [entry("王明"), entry("王明月")]);
		expect(counts("王明月看着王明", g)).toEqual([
			["王明", 1],
			["王明月", 1],
		]);
	});
	test("single characters need allowShort", () => {
		const text = "龙飞上天";
		expect(counts(text, glossary("zh", [entry("龙")]))).toEqual([]);
		expect(counts(text, glossary("zh", [entry("龙", { allowShort: true })]))).toEqual([["龙", 1]]);
	});
	test("aliases count toward their entry, sorted by count", () => {
		const g = glossary("zh", [entry("李四"), entry("王明", { aliases: ["明哥"] })]);
		expect(counts("明哥对王明说，李四来了", g)).toEqual([
			["王明", 2],
			["李四", 1],
		]);
	});
});

describe("Japanese", () => {
	test("matches through ruby", () => {
		expect(counts("強敵[とも]よ", glossary("ja", [entry("強敵")]))).toEqual([["強敵", 1]]);
		expect(normalizeTerm("強敵[とも]", "ja")).toBe("強敵");
	});
	test("katakana forms do not touch more katakana", () => {
		const g = glossary("ja", [entry("アル")]);
		expect(counts("アルバートが来た", g)).toEqual([]);
		expect(counts("アルは笑った", g)).toEqual([["アル", 1]]);
	});
});
