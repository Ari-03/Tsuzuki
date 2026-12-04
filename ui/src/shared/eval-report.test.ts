// The eval page reads the cost facts out of the report markdown. These tests
// run a real eval on the fake engine, so a change to the report's layout in
// src/translate/eval.ts fails here rather than silently on the page.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeEngines, HOLDOUT, prepareNovel, tsuzuki } from "../../../tests/e2e/helpers.ts";
import { reportBody, reportFacts } from "./eval-report.ts";
import { factRows } from "./words-eval.ts";

let markdown = "";
let cleanup = () => {};

beforeAll(async () => {
	const { engines } = fakeEngines("zh");
	const fixtures = await prepareNovel("zh", engines);
	cleanup = fixtures.cleanup;
	const result = await tsuzuki(["eval", "-C", fixtures.novel], engines);
	if (result.code !== 0) throw new Error(`eval failed: ${result.stderr}${result.stdout}`);
	const report = /report-(\d+)\.md/.exec(result.stdout)?.[1];
	if (report === undefined) throw new Error(`no report in: ${result.stdout}`);
	markdown = readFileSync(join(fixtures.novel, "eval", `report-${report}.md`), "utf8");
});
afterAll(() => cleanup());

describe("reportFacts on a real report", () => {
	test("reads every cost fact", () => {
		const facts = reportFacts(markdown);
		expect(facts).not.toBeNull();
		if (facts === null) return;
		expect(facts.chapters).toBe(HOLDOUT);
		expect(facts.models).toBe("claude-api · claude-sonnet-5-5");
		// The fake engine reports a price, so every amount is a number.
		const measured = facts.measuredUsd ?? 0;
		expect(measured).toBeGreaterThan(0);
		expect(facts.perChapterUsd).toBeCloseTo(measured / HOLDOUT, 3);
		expect(facts.per1kUsd).toBeGreaterThan(0);
		expect(facts.projectedUsd).toBeGreaterThan(0);
		expect(facts.leftChapters).toBe(3);
		expect(facts.cacheShare === null || facts.cacheShare >= 0).toBe(true);
	});

	test("the body drops the title, the opening line and the cost table it shows above", () => {
		const body = reportBody(markdown, reportFacts(markdown));
		expect(body.startsWith("## Chapters")).toBe(true);
		expect(body).not.toContain("# Eval report");
		expect(body).not.toContain("## Cost");
		expect(body).not.toContain("Projected cost of the rest");
	});

	test("without facts the body keeps the cost table", () => {
		const body = reportBody(markdown, null);
		expect(body.startsWith("## Cost")).toBe(true);
		expect(body).toContain("## Chapters");
	});
});

describe("reportFacts on hand-made reports", () => {
	const report = [
		"# Eval report, run 9",
		"",
		"8 holdout chapters · claude-api · claude-sonnet-5-5",
		"",
		"## Cost",
		"",
		"| | |",
		"|---|---|",
		"| Measured | $0.29 over 8 chapters |",
		"| Per chapter | $0.0360 |",
		"| Per 1,000 source characters | $0.0110 |",
		"| Cache hit share | 88% |",
		"| Left to translate | 769 chapters, 2,345,678 source characters |",
		"| Projected cost of the rest | $27.60 |",
		"",
		"## Chapters",
		"",
		"| Raw | Status |",
		"|---|---|",
		"| 404 | done |",
	].join("\n");

	test("numbers, the cache share and the models", () => {
		expect(reportFacts(report)).toEqual({
			chapters: 8,
			models: "claude-api · claude-sonnet-5-5",
			measuredUsd: 0.29,
			perChapterUsd: 0.036,
			per1kUsd: 0.011,
			cacheShare: 0.88,
			leftChapters: 769,
			projectedUsd: 27.6,
		});
	});

	test("a dash is null, not zero", () => {
		const facts = reportFacts(
			report.replace("| $0.0360 |", "| – |").replace("88%", "–").replace("$27.60", "–"),
		);
		expect(facts?.perChapterUsd).toBeNull();
		expect(facts?.cacheShare).toBeNull();
		expect(facts?.projectedUsd).toBeNull();
	});

	test("a report without a cost table has no facts, and its body is kept whole", () => {
		const other = "# Something else\n\nNo table here.";
		expect(reportFacts(other)).toBeNull();
		expect(reportBody(other, null)).toBe("No table here.");
	});

	test("the facts strip says them in words", () => {
		const facts = reportFacts(report);
		if (facts === null) throw new Error("no facts");
		expect(factRows(facts)).toEqual([
			{ label: "Per chapter", value: "$0.036", note: "measured on 8 chapters" },
			{ label: "The rest of the book", value: "$27.60", note: "projected for 769 chapters" },
			{ label: "Per 1,000 source characters", value: "$0.011", note: "$0.290 in total" },
			{ label: "From cache", value: "88%", note: "of the prompt" },
		]);
	});
});
