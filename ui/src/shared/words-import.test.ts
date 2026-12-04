import { describe, expect, test } from "bun:test";
import type { ImportedSide } from "./imports.ts";
import {
	importBlockedText,
	importedText,
	importResultText,
	nextAfterImport,
	parseMinChars,
	selectionText,
	sizeText,
	skippedText,
} from "./words-import.ts";

describe("words-import", () => {
	test("sizeText reads like Finder", () => {
		expect(sizeText(512)).toBe("512 bytes");
		expect(sizeText(812_400)).toBe("812 KB");
		expect(sizeText(8_200_000)).toBe("8.2 MB");
		expect(sizeText(1_500_000_000)).toBe("1.5 GB");
	});

	test("selectionText names one file and counts many", () => {
		expect(selectionText([{ name: "raw.epub", size: 8_200_000 }])).toBe("raw.epub, 8.2 MB");
		expect(
			selectionText([
				{ name: "1.txt", size: 2000 },
				{ name: "2.txt", size: 3000 },
			]),
		).toBe("2 files, 5 KB");
	});

	test("importedText says what a side holds", () => {
		expect(importedText("raw", 0)).toBe("Nothing imported yet.");
		expect(importedText("raw", 1180)).toBe("Now imported: 1,180 raw chapters.");
		expect(importedText("human", 1)).toBe("Now imported: 1 fan-translated chapter.");
	});

	test("importResultText gives the count and the first and last titles", () => {
		const side: ImportedSide = { side: "raw", chapters: 3, first: 1, last: 3, skipped: [] };
		const titles = new Map([
			[1, "第1章"],
			[3, "第3章"],
		]);
		const titleOf = (index: number) => titles.get(index) ?? null;
		expect(importResultText(side, titleOf)).toBe(
			"Imported 3 raw chapters, from “第1章” to “第3章”.",
		);
		expect(importResultText({ ...side, side: "human", chapters: 1, last: 1 }, titleOf)).toBe(
			"Imported 1 fan-translated chapter: “第1章”.",
		);
	});

	test("importResultText names a title that may not be shown by its number, and waits for titles", () => {
		const side: ImportedSide = { side: "raw", chapters: 3, first: 1, last: 3, skipped: [] };
		const titleOf = (index: number) => (index === 1 ? "第1章" : null);
		expect(importResultText(side, titleOf)).toBe(
			"Imported 3 raw chapters, from “第1章” to chapter 3.",
		);
		expect(importResultText(side, null)).toBe("Imported 3 raw chapters.");
		expect(importResultText({ ...side, chapters: 0, first: null, last: null }, titleOf)).toBe(
			"Imported 0 raw chapters.",
		);
	});

	test("skippedText", () => {
		expect(skippedText(1)).toBe("1 item was left out:");
		expect(skippedText(4)).toBe("4 items were left out:");
	});

	test("importBlockedText puts another command first, then work here, then the choice", () => {
		expect(importBlockedText({ chosen: 0, busy: true, busyElsewhere: true })).toMatch(
			/other command/,
		);
		expect(importBlockedText({ chosen: 2, busy: true, busyElsewhere: false })).toMatch(
			/work above/,
		);
		expect(importBlockedText({ chosen: 0, busy: false, busyElsewhere: false })).toBe(
			"Choose files for one side or both first.",
		);
		expect(importBlockedText({ chosen: 2, busy: false, busyElsewhere: false })).toBeNull();
	});

	test("parseMinChars takes whole numbers or empty", () => {
		expect(parseMinChars("")).toEqual({ minChars: null });
		expect(parseMinChars(" 50 ")).toEqual({ minChars: 50 });
		expect(parseMinChars("1.5")).toHaveProperty("error");
		expect(parseMinChars("-3")).toHaveProperty("error");
	});

	test("nextAfterImport names the missing side, then the pairing", () => {
		expect(nextAfterImport({ raw: 0, human: 0 })).toBe("Next, import the raw novel.");
		expect(nextAfterImport({ raw: 5, human: 0 })).toBe("Next, import the fan translation.");
		expect(nextAfterImport({ raw: 5, human: 3 })).toMatch(/Next, pair the raw chapters/);
	});
});
