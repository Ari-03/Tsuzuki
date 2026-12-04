import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type GlossaryEntry, type GlossaryMatch } from "../core/types.ts";
import { looksLikeRefusal, runQc } from "./index.ts";

function entry(
	source: string,
	rendering: string,
	extra: Partial<GlossaryEntry> = {},
): GlossaryEntry {
	return {
		source,
		rendering,
		type: "character",
		gender: "unknown",
		aliases: [],
		status: "locked",
		origin: "human",
		acceptedRenderings: [],
		reading: null,
		allowShort: false,
		chapterCount: 3,
		firstSeen: 1,
		note: null,
		basis: [],
		...extra,
	};
}

const SOURCES = {
	zh: ["王明走进了房间。", "他看着窗外的雨。", "“我们走吧。”王明说。"],
	ko: ["철수가 방에 들어왔다.", "그는 창밖의 비를 보았다.", "“가자.” 철수가 말했다."],
	ja: ["強敵[とも]が部屋に入った。", "彼は窓の外の雨を見た。", "「行こう」と強敵[とも]は言った。"],
};
const NAMES = { zh: "王明", ko: "철수", ja: "強敵" };
const RENDERINGS = { zh: "Wang Ming", ko: "Cheolsu", ja: "Rival" };

// A clean chapter: same paragraph count, the rendering present, and a length ratio that is the learned one.
function clean(lang: keyof typeof SOURCES) {
	const name = RENDERINGS[lang];
	const output = [
		`# Chapter 1`,
		`${name} walked into the room.`,
		"He watched the rain outside the window.",
		`"Let's go," ${name} said.`,
	].join("\n\n");
	const source = SOURCES[lang].join("\n\n");
	const body = output.slice(output.indexOf("\n\n") + 2);
	const sourceChars = [...source.replace(/\[[^\]]*\]/g, "")].length;
	const matched: GlossaryMatch[] = [{ entry: entry(NAMES[lang], name), count: 2 }];
	return {
		source,
		output,
		matched,
		lengthRatio: body.length / sourceChars,
		truncated: false,
		qc: DEFAULT_CONFIG.qc,
	};
}

describe("runQc", () => {
	test("clean chapters have no findings", () => {
		for (const lang of ["zh", "ko", "ja"] as const) expect(runQc(clean(lang))).toEqual([]);
	});

	test("empty output", () => {
		expect(runQc({ ...clean("zh"), output: "  \n\n " })).toEqual([
			{ severity: "flag", check: "empty" },
		]);
	});

	test("truncated", () => {
		expect(runQc({ ...clean("zh"), truncated: true })).toEqual([
			{ severity: "flag", check: "truncated" },
		]);
	});

	test("leftover CJK with samples", () => {
		const input = clean("zh");
		const output = input.output.replace("the rain", "the 雨水");
		expect(runQc({ ...input, output })).toEqual([
			{ severity: "flag", check: "leftover-cjk", samples: ["雨水"] },
		]);
	});

	test("missing locked rendering flags, provisional warns, accepted rendering passes", () => {
		const input = clean("ko");
		const other = entry("철수", "Chul-soo");
		expect(runQc({ ...input, matched: [{ entry: other, count: 2 }] })).toEqual([
			{ severity: "flag", check: "glossary-missing", source: "철수", expected: "Chul-soo" },
		]);
		const provisional = { ...other, status: "provisional" as const };
		expect(runQc({ ...input, matched: [{ entry: provisional, count: 2 }] })).toEqual([
			{ severity: "warn", check: "glossary-missing", source: "철수", expected: "Chul-soo" },
		]);
		const accepted = { ...other, acceptedRenderings: ["cheolsu"] };
		expect(runQc({ ...input, matched: [{ entry: accepted, count: 2 }] })).toEqual([]);
	});

	test("rendering must be a whole word", () => {
		const input = clean("zh");
		const partial = entry("王明", "Wang");
		const output = input.output.replaceAll("Wang Ming", "Wangming");
		expect(runQc({ ...input, output, matched: [{ entry: partial, count: 1 }] })).toEqual([
			{ severity: "flag", check: "glossary-missing", source: "王明", expected: "Wang" },
		]);
	});

	test("paragraph ratio out of bounds", () => {
		const input = clean("ja");
		const output = input.output
			.replace(/\n\n(?!#)/g, " ")
			.replace("# Chapter 1 ", "# Chapter 1\n\n");
		const findings = runQc({ ...input, output });
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			severity: "flag",
			check: "paragraph-ratio",
			min: 0.6,
			max: 1.6,
		});
		expect(findings[0]).toHaveProperty("ratio", 1 / 3);
	});

	test("length ratio out of bounds", () => {
		const input = clean("zh");
		const findings = runQc({ ...input, lengthRatio: input.lengthRatio * 3 });
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ severity: "flag", check: "length-ratio" });
	});

	test("plain-text refusal", () => {
		const input = clean("zh");
		const output = "I'm sorry, but I can't help translate this content.";
		expect(runQc({ ...input, output, lengthRatio: 50 })).toEqual([
			{ severity: "flag", check: "refusal-text", excerpt: "I can't help translate this content." },
		]);
	});
});

describe("looksLikeRefusal", () => {
	test("only short outputs count", () => {
		expect(looksLikeRefusal("I cannot assist with that.", 1000)).toBe("I cannot assist with that.");
		expect(looksLikeRefusal("I cannot assist with that.", 100)).toBeNull();
		expect(looksLikeRefusal("He smiled.", 1000)).toBeNull();
	});
});
