import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statusReport } from "../../../src/app/index.ts";
import type { Workspace } from "../../../src/core/store.ts";
import {
	type Chapter,
	type ChapterNotes,
	type QcFinding,
	type Translation,
	ZERO_USAGE,
} from "../../../src/core/types.ts";
import { initWorkspace } from "../../../src/store/index.ts";
import { type PublishedEval, publishEval } from "../../../src/translate/eval-stamp.ts";
import { BOOKS } from "../../../tests/e2e/helpers.ts";
import { type ChapterState, chapterRows, chapterView } from "./chapters.ts";
import { evalReport } from "./views.ts";

// A zh novel built straight in the store, no engine involved:
//   raw 1..10, human 1..5, aligned 1↔1, 2↔2-3 (a split), 3-4↔4 (a merge), 5↔5;
//   so the fan translation covers raw 1..5 and translate starts at 6. Holdout: raw 5.
//   6 done, 7 flagged, 8 refused by claude-api, 9 flagged for minors by the prepass
//   (no translate row), 10 pending without notes. 5 also has an eval row.
const BLOCKED_SECRET = "这一章绝不能出现在任何视图里";

let root = "";
let workspace: Workspace;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function chapter(side: Chapter["side"], index: number): Chapter {
	const book = BOOKS.zh;
	const title = side === "raw" ? book.title(index) : `Chapter ${index}`;
	const body = side === "raw" ? book.raw(index) : book.human(index);
	const text = [...body, index === 9 && side === "raw" ? BLOCKED_SECRET : ""].join("\n\n");
	return { side, index, title, text, sourceRef: `${index}.txt`, sha256: sha(text) };
}

function notes(rawIndex: number, generation: number, minors = false): ChapterNotes {
	return {
		rawIndex,
		summary: "The hero walks.",
		terms: [],
		contentFlags: {
			sexualContent: minors ? "explicit" : "none",
			minorsInSexualContent: minors,
			checkRefused: false,
		},
		model: "claude-haiku-5-5",
		generation,
		promptHash: null,
	};
}

/** A stored translate row (or eval row, with `purpose`) for raw chapter `rawIndex`. */
function translation(
	rawIndex: number,
	runId: number,
	generation: number,
	status: Translation["status"],
	purpose: Translation["purpose"] = "translate",
): Translation {
	const base = {
		rawIndex,
		purpose,
		runId,
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		requested: {
			engine: "claude-api",
			model: "claude-sonnet-5-5",
			effort: "medium",
			thinking: "adaptive",
		},
		attempts: 1,
		usage: ZERO_USAGE,
		costUsd: 0.036,
		costIsEstimate: false,
		createdAt: "2026-12-04T00:00:00.000Z",
		generation,
	} as const;
	switch (status) {
		case "done":
		case "flagged":
			return {
				...base,
				status,
				text: `${purpose} text: Ming walked.`,
				findings: status === "flagged" ? FINDINGS : [],
				prefixHash: "p",
				promptHash: null,
			};
		case "refused":
			return { ...base, status, refusedBy: ["claude-api"], unasked: [], detail: "declined" };
		case "blocked":
			return { ...base, status, reason: "minors-in-sexual-content" };
	}
}

/** An eval record at `generation` whose one chapter, raw 5, saved `text`. */
const published = (generation: number, text: string): PublishedEval => ({
	generation,
	markdown: `# Eval report\n\n## Mistranslations\n\n${text}\n`,
	facts: {
		chapters: 1,
		models: "openai-api · gpt-6.2-sol",
		measuredUsd: 0.02,
		perChapterUsd: 0.02,
		per1kUsd: null,
		cacheShare: null,
		leftChapters: 5,
		projectedUsd: 0.1,
		hasEstimate: true,
	},
	chapters: [
		{
			rawIndex: 5,
			status: "done",
			engine: "openai-api",
			model: "gpt-6.2-sol",
			costUsd: 0.02,
			costIsEstimate: true,
			text,
			problems: [],
			warnings: [],
		},
	],
});

const FINDINGS: QcFinding[] = [
	{ severity: "flag", check: "glossary-missing", source: "王明", expected: "Wang Ming" },
	{ severity: "flag", check: "leftover-cjk", samples: ["青云"] },
	{ severity: "warn", check: "paragraph-ratio", ratio: 1.7, min: 0.6, max: 1.6 },
];

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "tsuzuki-chapters-"));
	workspace = initWorkspace(join(root, "novel"), {
		title: "Chapters",
		author: null,
		sourceLang: "zh",
	});
	const { store } = workspace;
	store.replaceChapters(
		"raw",
		Array.from({ length: 10 }, (_, i) => chapter("raw", i + 1)),
	);
	store.replaceChapters(
		"human",
		Array.from({ length: 5 }, (_, i) => chapter("human", i + 1)),
	);
	store.saveAlignment([
		{ raw: { from: 1, to: 1 }, human: { from: 1, to: 1 }, confidence: 1, method: "auto" },
		{ raw: { from: 2, to: 2 }, human: { from: 2, to: 3 }, confidence: 0.9, method: "auto" },
		{ raw: { from: 3, to: 4 }, human: { from: 4, to: 4 }, confidence: 0.9, method: "auto" },
		{ raw: { from: 5, to: 5 }, human: { from: 5, to: 5 }, confidence: 1, method: "auto" },
	]);
	store.setHoldout(5);
	const generation = store.clearance();
	for (let i = 1; i <= 8; i++) store.saveNotes(notes(i, generation));
	store.saveNotes(notes(9, generation, true));
	const runId = store.startRun("translate");
	store.saveTranslation({ ...translation(6, runId, generation, "done"), costIsEstimate: true }, []);
	store.saveTranslation(translation(7, runId, generation, "flagged"), []);
	store.saveTranslation(translation(8, runId, generation, "refused"), []);
	store.saveTranslation(translation(5, runId, generation, "done", "eval"), []);
});

afterAll(() => {
	workspace.close();
	rmSync(root, { recursive: true, force: true });
});

/** Every key anywhere inside `value`. */
function keysOf(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(keysOf);
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}

describe("chapterRows", () => {
	test("gives one row per raw chapter with each state", () => {
		const rows = chapterRows(workspace);
		const states: ChapterState[] = rows.map((r) => r.state);
		expect(states).toEqual([
			"fan",
			"fan",
			"fan",
			"fan",
			"fan",
			"done",
			"flagged",
			"refused",
			"blocked",
			"pending",
		]);
		expect(rows.map((r) => r.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(rows[0]).toMatchObject({ title: "第1章", costUsd: null, model: null, problems: 0 });
		expect(rows[0]?.chars).toBeGreaterThan(0);
	});

	test("a chapter with flagged notes and no translate row is blocked and needs nothing", () => {
		const row = chapterRows(workspace).find((r) => r.index === 9);
		expect(workspace.store.latestTranslation(9, "translate")).toBeNull();
		expect(row).toMatchObject({ state: "blocked", needsNotes: false, costUsd: null });
	});

	test("a blocked row carries no title, so none of the chapter's text reaches the browser", () => {
		const row = chapterRows(workspace).find((r) => r.index === 9);
		expect(row?.title).toBe("");
		expect(workspace.store.getChapter("raw", 9)?.title).toBe("第9章");
	});

	test("carries cost, model, problems, holdout and missing notes", () => {
		const byIndex = new Map(chapterRows(workspace).map((r) => [r.index, r]));
		expect(byIndex.get(6)).toMatchObject({
			costUsd: 0.036,
			costIsEstimate: true,
			model: "claude-sonnet-5-5",
			problems: 0,
		});
		expect(byIndex.get(7)).toMatchObject({ problems: 2, needsNotes: false, costIsEstimate: false });
		expect(byIndex.get(10)).toMatchObject({ state: "pending", needsNotes: true });
		expect([...byIndex.values()].filter((r) => r.holdout).map((r) => r.index)).toEqual([5]);
	});

	test("agrees with tsuzuki status on done, flagged and refused", () => {
		const report = statusReport(workspace, (id) => ({ kind: "unavailable", id, reason: "no key" }));
		const rows = chapterRows(workspace);
		const indexes = (state: ChapterState) =>
			rows.filter((r) => r.state === state).map((r) => r.index);
		expect(indexes("flagged")).toEqual(report.flagged);
		expect(indexes("refused")).toEqual(report.refused);
		expect(indexes("done")).toHaveLength(report.chapters.translate.done);
		// Status counts chapter 9 as pending until translate records it; the table shows it blocked at once.
		expect(indexes("pending").length + indexes("blocked").length).toBe(
			report.chapters.translate.pending,
		);
	});
});

describe("chapterView", () => {
	test("a blocked chapter has the reason and no text or title on any side", () => {
		const view = chapterView(workspace, 9, "translate");
		expect(view).toEqual({
			index: 9,
			previous: 8,
			next: 10,
			purpose: "translate",
			runId: null,
			lang: "zh",
			holdout: false,
			state: "blocked",
			reason: "minors-in-sexual-content",
		});
		expect(keysOf(view)).not.toContain("text");
		expect(keysOf(view)).not.toContain("title");
		expect(JSON.stringify(view)).not.toContain(BLOCKED_SECRET);
		expect(JSON.stringify(chapterView(workspace, 9, "eval"))).not.toContain(BLOCKED_SECRET);
	});

	test("a split pair returns every fan-translated chapter, a merge the one they share", () => {
		const split = chapterView(workspace, 2, "translate");
		if (split.state === "blocked") throw new Error("chapter 2 should be readable");
		expect(split.state).toBe("fan");
		expect(split.fan.map((c) => c.index)).toEqual([2, 3]);
		expect(split.fanWithheld).toBeNull();
		expect(split.fan[1]?.text).toContain("day 3");
		expect(split.raw).toEqual({ title: "第2章", text: expect.stringContaining("王明") });
		const merged = chapterView(workspace, 4, "translate");
		if (merged.state === "blocked") throw new Error("chapter 4 should be readable");
		expect(merged.fan.map((c) => c.index)).toEqual([4]);
	});

	test("a flagged chapter gives its problems and warnings in words", () => {
		const view = chapterView(workspace, 7, "translate");
		if (view.state !== "flagged") throw new Error(`chapter 7 is ${view.state}`);
		expect(view.machine.problems).toEqual([
			'王明 should be rendered as "Wang Ming" but was not',
			"untranslated text left in the output: 青云",
		]);
		expect(view.machine.warnings).toHaveLength(1);
		expect(view.machine.text).toBe("translate text: Ming walked.");
		expect(view.fan).toEqual([]);
		expect(view.fanChapters).toBe(5);
	});

	test("a refused chapter names who refused and which configured engine has not", () => {
		const view = chapterView(workspace, 8, "translate");
		if (view.state !== "refused") throw new Error(`chapter 8 is ${view.state}`);
		expect(view).toMatchObject({
			refusedBy: ["claude-api"],
			untried: ["openai-api"],
			machine: null,
		});
	});

	test("the eval purpose shows the eval row of a held-out chapter", () => {
		const view = chapterView(workspace, 5, "eval");
		if (view.state !== "done") throw new Error(`chapter 5 is ${view.state}`);
		expect(view).toMatchObject({ holdout: true, purpose: "eval" });
		expect(view.machine.text).toBe("eval text: Ming walked.");
		expect(chapterView(workspace, 5, "translate")).toMatchObject({ state: "fan", machine: null });
	});

	test("an eval run's link shows what that run saved, only while its record is current", async () => {
		const { store } = workspace;
		const generation = store.clearance();
		await publishEval(workspace, 41, published(generation, "run 41 text"), []);
		await publishEval(workspace, 42, published(generation - 1, "run 42 text"), []);

		const view = chapterView(workspace, 5, "eval", 41);
		if (view.state !== "done") throw new Error(`chapter 5 is ${view.state}`);
		expect(view).toMatchObject({ runId: 41, purpose: "eval" });
		expect(view.machine).toMatchObject({ text: "run 41 text", model: "gpt-6.2-sol" });
		// Without the run, the reader still shows the current eval row.
		const latest = chapterView(workspace, 5, "eval");
		if (latest.state !== "done") throw new Error(`chapter 5 is ${latest.state}`);
		expect(latest.machine.text).toBe("eval text: Ming walked.");

		expect(() => chapterView(workspace, 5, "eval", 43)).toThrow(
			"There is no eval report for run 43.",
		);
		// The block check comes before the run is read.
		expect(chapterView(workspace, 9, "eval", 41)).toMatchObject({ state: "blocked" });
	});

	test("U22: a run whose record is older than the counter gives numbers only, in the reader and the report", async () => {
		const { store } = workspace;
		await publishEval(workspace, 44, published(store.clearance() - 1, "run 44 text"), []);
		let message = "";
		try {
			chapterView(workspace, 5, "eval", 44);
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toContain("was made before the clearance changed");
		expect(message).not.toContain("run 44 text");

		const report = evalReport(workspace, 44);
		expect(report).toMatchObject({ runId: 44, current: false, markdown: "", chapters: [] });
		expect(report.reason).toBeString();
		expect(report.facts).toMatchObject({ measuredUsd: 0.02, hasEstimate: true });
		expect(JSON.stringify(report)).not.toContain("run 44 text");
	});

	test("an eval record that is a link out of the novel is never read", () => {
		const { store, paths } = workspace;
		const outside = mkdtempSync(join(tmpdir(), "tsuzuki-outside-"));
		try {
			// A current, well-formed record outside the novel, linked into eval/.
			const leaked = "text from outside the novel";
			writeFileSync(
				join(outside, "report-77.json"),
				JSON.stringify(published(store.clearance(), leaked)),
			);
			symlinkSync(join(outside, "report-77.json"), join(paths.evalDir, "report-77.json"));
			for (const read of [
				() => chapterView(workspace, 5, "eval", 77),
				() => evalReport(workspace, 77),
			]) {
				let message = "";
				try {
					read();
				} catch (error) {
					message = error instanceof Error ? error.message : "";
				}
				expect(message).toContain("leads out of the novel folder");
				expect(message).not.toContain(leaked);
			}
		} finally {
			rmSync(join(paths.evalDir, "report-77.json"), { force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("a pair's fan translation is withheld when another of its raw chapters is blocked", () => {
		// Its own novel: raw 1-2 merge into fan chapter 1, and raw 2 is flagged for minors.
		const novel = initWorkspace(join(root, "merge"), {
			title: "Merge",
			author: null,
			sourceLang: "zh",
		});
		try {
			const { store } = novel;
			store.replaceChapters("raw", [chapter("raw", 1), chapter("raw", 2)]);
			const fanText = "The fan translation of both raw chapters, the blocked one included.";
			store.replaceChapters("human", [
				{ ...chapter("human", 1), text: fanText, sha256: sha(fanText) },
			]);
			store.saveAlignment([
				{ raw: { from: 1, to: 2 }, human: { from: 1, to: 1 }, confidence: 1, method: "auto" },
			]);
			store.saveNotes(notes(1, store.clearance()));
			store.saveNotes(notes(2, store.clearance(), true));

			const view = chapterView(novel, 1, "translate");
			if (view.state === "blocked") throw new Error("chapter 1 is clean and should be readable");
			expect(view.raw.text).toContain("王明");
			expect(view.fan).toEqual([]);
			expect(view.fanWithheld).toBe("blocked");
			expect(JSON.stringify(view)).not.toContain(fanText);
			expect(chapterView(novel, 2, "translate")).toMatchObject({ state: "blocked" });
		} finally {
			novel.close();
		}
	});

	test("U21: a pair's fan translation waits until every raw chapter of the pair is checked", () => {
		// Raw 1 pairs with fan chapter 1 but has no notes yet: nothing clears the fan text (H7).
		const novel = initWorkspace(join(root, "unchecked"), {
			title: "Unchecked",
			author: null,
			sourceLang: "zh",
		});
		try {
			const { store } = novel;
			store.replaceChapters("raw", [chapter("raw", 1), chapter("raw", 2)]);
			const fanText = "The fan translation of a chapter nothing has checked.";
			store.replaceChapters("human", [
				{ ...chapter("human", 1), text: fanText, sha256: sha(fanText) },
			]);
			store.saveAlignment([
				{ raw: { from: 1, to: 1 }, human: { from: 1, to: 1 }, confidence: 1, method: "auto" },
			]);
			const view = chapterView(novel, 1, "translate");
			if (view.state === "blocked") throw new Error("chapter 1 is not blocked");
			expect(view.raw.text).toContain("王明");
			expect(view.fan).toEqual([]);
			expect(view.fanWithheld).toBe("unchecked");
			expect(JSON.stringify(view)).not.toContain(fanText);

			store.saveNotes(notes(1, store.clearance()));
			const checked = chapterView(novel, 1, "translate");
			if (checked.state === "blocked") throw new Error("chapter 1 is clean");
			expect(checked.fanWithheld).toBeNull();
			expect(checked.fan.map((c) => c.text)).toEqual([fanText]);
		} finally {
			novel.close();
		}
	});

	test("U20: after a raise a translated chapter is stale and no machine text leaves the store", () => {
		// Raw 1 pairs with fan chapter 1; raw 2 and 3 have translate rows, raw 3 an eval row too;
		// raw 4 was refused.
		const novel = initWorkspace(join(root, "stale"), {
			title: "Stale",
			author: null,
			sourceLang: "zh",
		});
		try {
			const { store } = novel;
			store.replaceChapters(
				"raw",
				[1, 2, 3, 4].map((i) => chapter("raw", i)),
			);
			store.replaceChapters("human", [chapter("human", 1)]);
			store.saveAlignment([
				{ raw: { from: 1, to: 1 }, human: { from: 1, to: 1 }, confidence: 1, method: "auto" },
			]);
			store.setHoldout(3);
			const before = store.clearance();
			for (let i = 1; i <= 4; i++) store.saveNotes(notes(i, before));
			const runId = store.startRun("translate");
			store.saveTranslation(translation(2, runId, before, "done"), []);
			store.saveTranslation(translation(3, runId, before, "flagged"), []);
			store.saveTranslation(translation(3, runId, before, "done", "eval"), []);
			store.saveTranslation(translation(4, runId, before, "refused"), []);
			expect(chapterView(novel, 2, "translate")).toMatchObject({ state: "done" });
			expect(chapterView(novel, 4, "translate")).toMatchObject({ detail: "declined" });

			store.setHoldout(2); // a changed holdout raises the generation
			expect(store.clearance()).toBeGreaterThan(before);

			for (const [index, purpose] of [
				[2, "translate"],
				[3, "translate"],
				[3, "eval"],
			] as const) {
				const view = chapterView(novel, index, purpose);
				expect(view).toMatchObject({ state: "stale", machine: null });
				expect(JSON.stringify(view)).not.toContain("Ming walked");
			}
			// A refused row has no text and is not sent again without --retry-refused, so it stays
			// refused; the provider's words from before the raise are withheld.
			expect(chapterView(novel, 4, "translate")).toMatchObject({
				state: "refused",
				refusedBy: ["claude-api"],
				detail: "",
			});
			const rows = chapterRows(novel);
			expect(rows.map((r) => r.state)).toEqual(["fan", "stale", "stale", "refused"]);
			expect(rows[2]).toMatchObject({ problems: 0, needsNotes: true });
			// tsuzuki status counts the same chapters as set aside, and as pending, and 4 as refused.
			const report = statusReport(novel, (id) => ({ kind: "unavailable", id, reason: "no key" }));
			expect(report.chapters.translate).toMatchObject({
				setAside: 2,
				pending: 2,
				done: 0,
				refused: 1,
			});
			expect(report.refused).toEqual([4]);
		} finally {
			novel.close();
		}
	});

	test("the first and last chapters have one neighbour; pending has no machine text", () => {
		expect(chapterView(workspace, 1, "translate")).toMatchObject({ previous: null, next: 2 });
		expect(chapterView(workspace, 10, "translate")).toMatchObject({
			previous: 9,
			next: null,
			state: "pending",
			machine: null,
		});
	});

	test("an index out of range throws a plain sentence", () => {
		for (const index of [0, 11, 2.5, -1]) {
			expect(() => chapterView(workspace, index, "translate")).toThrow(
				`There is no raw chapter ${index}. This novel has raw chapters 1 to 10.`,
			);
		}
	});
});
