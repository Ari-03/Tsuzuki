import { describe, expect, test } from "bun:test";
import { cjkSamples, containsCjk, paragraphs, stripRuby } from "./index.ts";

describe("paragraphs", () => {
	test("splits on blank lines, trims and drops empties", () => {
		expect(paragraphs("  one \n\n\n two\nstill two \n  \nthree\n\n")).toEqual([
			"one",
			"two\nstill two",
			"three",
		]);
	});
});

describe("stripRuby", () => {
	test("removes kana readings after CJK", () => {
		expect(stripRuby("強敵[とも]よ")).toBe("強敵よ");
		expect(stripRuby("魔王[サタン]")).toBe("魔王");
	});
	test("leaves other brackets alone", () => {
		expect(stripRuby("note [注]")).toBe("note [注]");
		expect(stripRuby("本[注]")).toBe("本[注]");
		expect(stripRuby("[とも]")).toBe("[とも]");
	});
});

describe("containsCjk and cjkSamples", () => {
	test("detects each script", () => {
		for (const s of ["漢", "ひ", "カ", "한"]) expect(containsCjk(`abc ${s}`)).toBe(true);
		expect(containsCjk("plain English — “quoted”.")).toBe(false);
	});
	test("returns distinct runs up to max", () => {
		expect(cjkSamples("a 王明 b 王明 c 철수 d カ e 漢", 3)).toEqual(["王明", "철수", "カ"]);
	});
});
