import { describe, expect, test } from "bun:test";
import type { RunSnapshot } from "../../../src/core/run.ts";
import type { Activity } from "./events.ts";
import {
	BUILD_DURING_TRANSLATE,
	buildBlockText,
	builtText,
	CHOICE_DURING_RUN,
	contentLines,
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

	test("Build waits for this server's translate run, and a changed choice for any activity", () => {
		const snapshot: RunSnapshot = {
			state: { kind: "running" },
			total: 4,
			pending: 2,
			inFlight: 2,
			done: 0,
			flagged: 0,
			refused: 0,
			blocked: 0,
			failed: 0,
			aborted: 0,
			spentUsd: 0,
			runSpentUsd: 0,
			budgetUsd: null,
			avgCostUsd: null,
			projectedUsd: 0,
			concurrency: 2,
			startedAt: 0,
			finishing: false,
		};
		const run = (command: "translate" | "prepass"): Activity => ({
			kind: "run",
			runId: 3,
			command,
			choice: {
				engine: "claude-api",
				model: "claude-sonnet-5-5",
				effort: "medium",
				thinking: "adaptive",
			},
			snapshot,
			cacheShare: null,
			hasEstimate: false,
		});
		expect(buildBlockText(run("translate"), false)).toBe(BUILD_DURING_TRANSLATE);
		expect(buildBlockText(run("translate"), true)).toBe(BUILD_DURING_TRANSLATE);
		expect(buildBlockText(run("prepass"), false)).toBeNull();
		expect(buildBlockText(run("prepass"), true)).toBe(CHOICE_DURING_RUN);
		expect(buildBlockText({ kind: "task", command: "glossary", startedAt: 1 }, true)).toBe(
			CHOICE_DURING_RUN,
		);
		expect(buildBlockText(null, true)).toBeNull();
	});
});
