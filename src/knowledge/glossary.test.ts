import { describe, expect, test } from "bun:test";
import type { Glossary, GlossaryEntry, Term } from "../core/types.ts";
import { mergeTerms, type TermObservation } from "./index.ts";

const term = (source: string, rendering: string, extra: Partial<Term> = {}): Term => ({
	source,
	rendering,
	type: "character",
	gender: "male",
	aliases: [],
	...extra,
});
const seen = (t: Term, ...chapters: number[]): TermObservation[] =>
	chapters.map((rawIndex) => ({ term: t, rawIndex, basis: [{ from: rawIndex, to: rawIndex }] }));
const empty = (sourceLang: Glossary["sourceLang"]): Glossary => ({
	version: 1,
	sourceLang,
	entries: [],
});

const entry = (source: string, extra: Partial<GlossaryEntry>): GlossaryEntry => ({
	...term(source, "Old"),
	status: "locked",
	origin: "human",
	acceptedRenderings: ["O."],
	reading: null,
	allowShort: false,
	chapterCount: 9,
	firstSeen: 1,
	note: null,
	basis: [],
	...extra,
});

describe("mergeTerms", () => {
	test("locks a term seen in 3 chapters with one rendering", () => {
		const glossary = mergeTerms(seen(term("王明", "Wang Ming"), 3, 1, 2), empty("zh"), "human");
		expect(glossary.entries).toEqual([
			{
				...term("王明", "Wang Ming"),
				status: "locked",
				origin: "human",
				acceptedRenderings: [],
				reading: null,
				allowShort: false,
				chapterCount: 3,
				firstSeen: 1,
				note: null,
				basis: [{ from: 1, to: 3 }],
			},
		]);
	});

	test("a 50/50 split stays provisional with both renderings in the note", () => {
		const glossary = mergeTerms(
			[...seen(term("李华", "Li Hua"), 1, 2), ...seen(term("李华", "Lee Hwa"), 3, 4)],
			empty("zh"),
			"human",
		);
		const [only] = glossary.entries;
		expect(glossary.entries).toHaveLength(1);
		expect(only?.status).toBe("provisional");
		expect(only?.note).toContain("Li Hua");
		expect(only?.note).toContain("Lee Hwa");
	});

	test("a term seen in one chapter is provisional; prepass is always provisional", () => {
		expect(
			mergeTerms(seen(term("王明", "Wang Ming"), 1), empty("zh"), "human").entries[0]?.status,
		).toBe("provisional");
		const prepass = mergeTerms(seen(term("王明", "Wang Ming"), 1, 2, 3), empty("zh"), "prepass");
		expect(prepass.entries[0]).toMatchObject({ status: "provisional", origin: "prepass" });
	});

	test("merges 철수가 and 철수 into one Korean entry", () => {
		const glossary = mergeTerms(
			[...seen(term("철수가", "Cheolsu"), 1), ...seen(term("철수", "Cheolsu"), 2)],
			empty("ko"),
			"human",
		);
		expect(glossary.entries.map((e) => [e.source, e.rendering, e.chapterCount, e.status])).toEqual([
			["철수", "Cheolsu", 2, "locked"],
		]);
	});

	test("an incremental prepass drops the provisional 철수가 entry once 철수 is seen", () => {
		const first = seen(term("철수가", "Cheolsu"), 1);
		const before = mergeTerms(first, empty("ko"), "prepass");
		const locked = entry("철수는", { rendering: "Cheolsu" });
		const existing: Glossary = { ...before, entries: [...before.entries, locked] };
		const after = mergeTerms(
			[...first, ...seen(term("철수는", "Cheolsu"), 2), ...seen(term("철수", "Cheolsu"), 3)],
			existing,
			"prepass",
		);
		expect(after.entries.map((e) => [e.source, e.aliases])).toEqual([
			["철수", ["철수가", "철수는"]],
			["철수는", locked.aliases],
		]);
	});

	test("a Korean name is not folded into a shorter name rendered differently", () => {
		const glossary = mergeTerms(
			[...seen(term("김민아", "Kim Mina"), 1, 2), ...seen(term("김민", "Kim Min"), 3, 4)],
			empty("ko"),
			"human",
		);
		expect(glossary.entries.map((e) => [e.source, e.rendering, e.chapterCount])).toEqual([
			["김민", "Kim Min", 2],
			["김민아", "Kim Mina", 2],
		]);
	});

	test("a fold drops only a provisional prepass entry with the folded rendering", () => {
		const mina = entry("김민아", {
			rendering: "Kim Mina",
			status: "provisional",
			origin: "prepass",
		});
		const cheolsu = entry("철수가", { rendering: "Cheolsu", status: "provisional" });
		const existing: Glossary = { ...empty("ko"), entries: [mina, cheolsu] };
		const glossary = mergeTerms(
			[
				...seen(term("김민", "Kim Min"), 1),
				...seen(term("김민아", "Kim Min"), 2),
				...seen(term("철수", "Cheolsu"), 1),
				...seen(term("철수가", "Cheolsu"), 2),
			],
			existing,
			"human",
		);
		expect(glossary.entries.find((e) => e.source === "김민아")).toEqual(mina);
		expect(glossary.entries.find((e) => e.source === "철수가")).toEqual(cheolsu);
	});

	test("never alters an existing manual or locked entry", () => {
		const manual = entry("王明", { status: "provisional", origin: "manual" });
		const locked = entry("青云宗", { type: "organization", gender: "unknown" });
		const existing: Glossary = { ...empty("zh"), entries: [manual, locked] };
		const observations = [
			...seen(term("王明", "Wang Ming"), 1, 2, 3),
			...seen(term("青云宗", "Blue Cloud Sect"), 1, 2, 3),
			...seen(term("小明", "Xiao Ming"), 4),
		];
		for (const origin of ["human", "prepass"] as const) {
			const glossary = mergeTerms(observations, existing, origin);
			expect(glossary.entries.find((e) => e.source === "王明")).toEqual(manual);
			expect(glossary.entries.find((e) => e.source === "青云宗")).toEqual(locked);
			expect(glossary.entries.map((e) => e.source)).toContain("小明");
		}
	});

	test("an observation of an existing alias counts for that entry", () => {
		const existing: Glossary = {
			...empty("zh"),
			entries: [entry("王明", { aliases: ["明哥"] })],
		};
		const glossary = mergeTerms(seen(term("明哥", "Brother Ming"), 5), existing, "prepass");
		expect(glossary.entries).toEqual(existing.entries);
	});

	test("is deterministic and sorted by source", () => {
		const observations = [
			...seen(term("王明", "Wang Ming"), 2, 1),
			...seen(term("青云宗", "Azure Cloud Sect", { type: "organization" }), 1),
			...seen(term("李华", "Li Hua", { aliases: ["小华"] }), 3),
			...seen(term("李华", "Lee Hwa"), 4),
		];
		const first = mergeTerms(observations, empty("zh"), "human");
		const second = mergeTerms([...observations].reverse(), empty("zh"), "human");
		expect(second).toEqual(first);
		const sources = first.entries.map((e) => e.source);
		expect(sources).toEqual([...sources].sort());
		expect(first.entries.find((e) => e.source === "李华")?.aliases).toEqual(["小华"]);
	});
});
