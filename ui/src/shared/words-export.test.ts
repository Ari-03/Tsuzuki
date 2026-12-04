import { describe, expect, test } from "bun:test";
import * as words from "./words-export.ts";
import {
	builtText,
	CHOICE_DURING_RUN,
	contentLines,
	epubInvalidText,
	fileSize,
} from "./words-export.ts";

const counts = { human: 10, translated: 18, flagged: 2, refused: 0, blocked: 1, pending: 0 };

describe("export words", () => {
	test("fileSize uses bytes, KB and MB", () => {
		expect(fileSize(900)).toBe("900 bytes");
		expect(fileSize(1)).toBe("1 byte");
		expect(fileSize(13_400)).toBe("13 KB");
		expect(fileSize(4_120_000)).toBe("4.1 MB");
	});

	test("builtText is relative for a day, then a date", () => {
		const now = new Date(2026, 11, 4, 10, 30).getTime();
		expect(builtText(now - 20_000, now)).toBe("built just now");
		expect(builtText(now - 60_000, now)).toBe("built 1 minute ago");
		expect(builtText(now - 2 * 60_000, now)).toBe("built 2 minutes ago");
		expect(builtText(now - 3 * 3_600_000, now)).toBe("built 3 hours ago");
		expect(builtText(new Date(2026, 11, 1, 9, 5).getTime(), now)).toBe("built on 1 Dec at 09:05");
	});

	test("contentLines lists the fan translation only when it comes first, and skips empty kinds", () => {
		expect(contentLines(counts, true)).toEqual([
			{ label: "Fan-translated chapters, first", value: "10" },
			{ label: "Translated by Tsuzuki", value: "18" },
			{ label: "Flagged by the checks, included as they are", value: "2" },
			{ label: "Placeholders for blocked chapters", value: "1" },
		]);
		expect(contentLines(counts, false).map((line) => line.label)).not.toContain(
			"Fan-translated chapters, first",
		);
		expect(contentLines({ ...counts, refused: 3 }, false)).toContainEqual({
			label: "Placeholders for chapters a provider declined",
			value: "3",
		});
		expect(contentLines({ ...counts, pending: 2 }, false)).toContainEqual({
			label: "Placeholders for chapters not translated yet",
			value: "2",
		});
	});

	test("an invalid EPUB says to build it again and no longer mentions translate (U21, U27)", () => {
		expect(epubInvalidText).toBe(
			"This EPUB is not the file its last build recorded, or it holds something that may not be shown now. Build it again to download it.",
		);
		expect(epubInvalidText).not.toMatch(/translat/i);
		expect(CHOICE_DURING_RUN).not.toMatch(/translat/i);
		// Builds may overlap a translate run now; nothing refuses them for it.
		expect(Object.keys(words)).not.toContain("BUILD_DURING_TRANSLATE");
		expect(Object.keys(words)).not.toContain("buildBlockText");
	});
});
