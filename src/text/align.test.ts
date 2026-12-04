import { describe, expect, test } from "bun:test";
import type { ChapterInfo, Side } from "../core/types.ts";
import { alignChapters, chapterNumber } from "./align.ts";

function chapter(side: Side, index: number, title: string, charCount: number): ChapterInfo {
	return { side, index, title, charCount, sourceRef: `${side}-${index}`, sha256: "" };
}

// Deterministic raw lengths between 2,000 and 4,000 chars.
const rawLength = (n: number) => 2000 + ((n * 7919) % 2000);
const RATIO = 1.3;
// Human length for a share of raw chapter n, with a little noise.
const humanLength = (n: number, share = 1) =>
	Math.round(rawLength(n) * RATIO * share * (1 + (((n * 31) % 11) - 5) / 100));

function rawBook(count: number) {
	return Array.from({ length: count }, (_, i) =>
		chapter("raw", i + 1, `第${i + 1}章`, rawLength(i + 1)),
	);
}

describe("alignChapters", () => {
	test("finds a split, a merge and a translator note", () => {
		const raw = rawBook(12);
		const titles: [string, number][] = [
			["Chapter 1", humanLength(1)],
			["Chapter 2", humanLength(2)],
			["Chapter 3", humanLength(3)],
			["Chapter 4", humanLength(4)],
			["Chapter 5 (1)", humanLength(5, 0.5)],
			["Chapter 5 (2)", humanLength(5, 0.5)],
			["Chapter 6", humanLength(6)],
			["Chapter 7", humanLength(7)],
			["Translator's Note", 1500],
			["Chapter 8", humanLength(8)],
			["Chapter 9-10", humanLength(9) + humanLength(10)],
			["Chapter 11", humanLength(11)],
			["Chapter 12", humanLength(12)],
		];
		const human = titles.map(([title, length], i) => chapter("human", i + 1, title, length));
		const groups = alignChapters(raw, human);

		expect(groups.map((g) => [g.raw, g.human])).toEqual([
			[
				{ from: 1, to: 1 },
				{ from: 1, to: 1 },
			],
			[
				{ from: 2, to: 2 },
				{ from: 2, to: 2 },
			],
			[
				{ from: 3, to: 3 },
				{ from: 3, to: 3 },
			],
			[
				{ from: 4, to: 4 },
				{ from: 4, to: 4 },
			],
			[
				{ from: 5, to: 5 },
				{ from: 5, to: 6 },
			],
			[
				{ from: 6, to: 6 },
				{ from: 7, to: 7 },
			],
			[
				{ from: 7, to: 7 },
				{ from: 8, to: 8 },
			],
			[null, { from: 9, to: 9 }],
			[
				{ from: 8, to: 8 },
				{ from: 10, to: 10 },
			],
			[
				{ from: 9, to: 10 },
				{ from: 11, to: 11 },
			],
			[
				{ from: 11, to: 11 },
				{ from: 12, to: 12 },
			],
			[
				{ from: 12, to: 12 },
				{ from: 13, to: 13 },
			],
		]);
		for (const g of groups) {
			expect(g.method).toBe("auto");
			expect(g.confidence).toBeGreaterThanOrEqual(0);
			expect(g.confidence).toBeLessThanOrEqual(1);
		}
		const isOneToOne = (g: (typeof groups)[number]) =>
			g.raw?.from === g.raw?.to && g.human?.from === g.human?.to && g.raw && g.human;
		const oneToOne = groups.filter(isOneToOne).map((g) => g.confidence);
		const others = groups.filter((g) => !isOneToOne(g)).map((g) => g.confidence);
		expect(Math.min(...oneToOne)).toBeGreaterThan(Math.max(...others));
	});

	test("leaves trailing raw chapters ungrouped when the human side is shorter", () => {
		const raw = rawBook(10);
		const human = Array.from({ length: 7 }, (_, i) =>
			chapter("human", i + 1, `Chapter ${i + 1}`, humanLength(i + 1)),
		);
		const groups = alignChapters(raw, human);
		expect(groups).toHaveLength(7);
		expect(groups.map((g) => g.raw?.from)).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(groups.map((g) => g.human?.from)).toEqual([1, 2, 3, 4, 5, 6, 7]);
	});

	test("works without chapter numbers", () => {
		const raw = rawBook(6).map((c) => ({ ...c, title: "无题" }));
		const human = raw.map((c) => chapter("human", c.index, "Untitled", humanLength(c.index)));
		expect(alignChapters(raw, human).map((g) => [g.raw?.from, g.human?.from])).toEqual([
			[1, 1],
			[2, 2],
			[3, 3],
			[4, 4],
			[5, 5],
			[6, 6],
		]);
	});

	test("empty human side gives no groups", () => {
		expect(alignChapters(rawBook(3), [])).toEqual([]);
	});
});

test("chapterNumber", () => {
	expect(chapterNumber("Chapter 118a")).toBe(118);
	expect(chapterNumber("第１２章")).toBe(12);
	expect(chapterNumber("第一百一十二章 决战")).toBe(112);
	expect(chapterNumber("第十五話")).toBe(15);
	expect(chapterNumber("제5화")).toBe(5);
	expect(chapterNumber("Translator's Note")).toBeNull();
});
