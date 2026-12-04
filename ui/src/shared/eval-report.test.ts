// The eval page shows the published report: its cost facts arrive as data
// (`EvalFacts` in the report's JSON record) and its markdown is rendered
// without the title. These tests run a real eval on the fake engine, so a
// change to the record or the report's layout fails here rather than on the page.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalFacts } from "../../../src/app/index.ts";
import { fakeEngines, HOLDOUT, prepareNovel, tsuzuki } from "../../../tests/e2e/helpers.ts";
import { reportBody } from "./eval-report.ts";
import { factRows } from "./words-eval.ts";

let markdown = "";
let record: unknown = null;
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
	record = JSON.parse(readFileSync(join(fixtures.novel, "eval", `report-${report}.json`), "utf8"));
});
afterAll(() => cleanup());

// The published record's facts, checked field by field so the test owns no cast.
function factsOf(value: unknown): Partial<Record<keyof EvalFacts, unknown>> {
	if (typeof value !== "object" || value === null || !("facts" in value)) return {};
	const { facts } = value;
	return typeof facts === "object" && facts !== null ? facts : {};
}

describe("a real report", () => {
	test("the published record carries every cost fact as a number, with the estimate flag (U35)", () => {
		const facts = factsOf(record);
		expect(facts.chapters).toBe(HOLDOUT);
		expect(facts.models).toBe("claude-api · claude-sonnet-5-5");
		expect(facts.measuredUsd).toBeGreaterThan(0);
		expect(facts.leftChapters).toBe(3);
		expect(typeof facts.hasEstimate).toBe("boolean");
	});

	test("the body drops the title, the opening line and the cost section the facts strip shows", () => {
		const body = reportBody(markdown);
		expect(body.startsWith("## Chapters")).toBe(true);
		expect(body).not.toContain("# Eval report");
		expect(body).not.toContain("## Cost");
		expect(body).not.toContain("Per chapter");
	});
});

describe("hand-made facts", () => {
	const facts: EvalFacts = {
		chapters: 8,
		models: "claude-api · claude-sonnet-5-5",
		measuredUsd: 0.29,
		perChapterUsd: 0.036,
		per1kUsd: 0.011,
		cacheShare: 0.88,
		leftChapters: 769,
		projectedUsd: 27.6,
		hasEstimate: false,
	};

	test("the facts strip says them in words", () => {
		expect(factRows(facts)).toEqual([
			{ label: "Per chapter", value: "$0.036", note: "measured on 8 chapters" },
			{ label: "The rest of the book", value: "$27.60", note: "projected for 769 chapters" },
			{ label: "Per 1,000 source characters", value: "$0.011", note: "$0.290 in total" },
			{ label: "From cache", value: "88%", note: "of the prompt" },
		]);
	});

	test("an amount priced in part by estimate shows ~ (U35)", () => {
		const rows = factRows({ ...facts, hasEstimate: true });
		expect(rows.map((row) => row.value)).toEqual(["~$0.036", "~$27.60", "~$0.011", "88%"]);
		expect(rows[2]?.note).toBe("~$0.290 in total");
	});

	test("a missing number is a dash", () => {
		const rows = factRows({ ...facts, perChapterUsd: null, projectedUsd: null, cacheShare: null });
		expect(rows.map((row) => row.value)).toEqual(["–", "–", "$0.011", "–"]);
	});

	test("a report without a title keeps its body whole", () => {
		expect(reportBody("No table here.")).toBe("No table here.");
	});

	test("the cost section goes, whether or not a section follows it", () => {
		const head = "# Eval report, run 9\n\n8 holdout chapters · none\n\n";
		const cost = "## Cost\n\n| | |\n|---|---|\n| Per chapter | $0.036 |\n\n";
		expect(reportBody(`${head}${cost}## Chapters\n\nrows\n`)).toBe("## Chapters\n\nrows");
		expect(reportBody(`${head}${cost}`)).toBe("");
	});
});
