import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup } from "../core/types.ts";
import { createFakeEngine } from "../engines/fake.ts";
import { translateStep, writeEvalReport } from "./index.ts";
import { chapterInBody, cleanTranslation, makeBook, providerOf, rawChapter } from "./test-book.ts";

const signal = new AbortController().signal;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

// Translates the holdout for eval; a chapter without notes fails its job.
async function evaluated(options: Parameters<typeof makeBook>[1]): Promise<Workspace> {
	const { ws, cleanup } = makeBook("zh", options);
	cleanups.push(cleanup);
	ws.store.startRun("test");
	const primary = createFakeEngine({
		id: "claude-api",
		respond: (request) => {
			const { title, text } = chapterInBody(request.body);
			return { kind: "ok", text: cleanTranslation("zh", text, `Translated ${title}`) };
		},
	});
	const step = translateStep(ws, providerOf(primary), 1, {
		purpose: "eval",
		range: null,
		limit: null,
		retryFlagged: false,
		choice: ws.config.translate,
	});
	for (const job of step.jobs) await step.worker(job, signal).catch(() => undefined);
	return ws;
}

async function judgedReport(ws: Workspace) {
	ws.store.startRun("test");
	const judge = createFakeEngine({
		id: "openai-api",
		respond: () => ({
			kind: "ok",
			text: JSON.stringify({ accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] }),
		}),
	});
	const { reportPath, rows } = await writeEvalReport(ws, 2, {
		choice: ws.config.translate,
		judge: {
			engines: providerOf(judge),
			choice: ws.config.fallback ?? ws.config.translate,
			signal,
		},
		generation: ws.store.clearance(),
	});
	return { judge, rows, report: readFileSync(reportPath, "utf8") };
}

describe("eval judge on an unsendable holdout chapter", () => {
	test.each(["refused", "minors"] as const)(
		"a chapter blocked (%s) is listed under Judge failures as not sent",
		async (kind) => {
			const book = await evaluated({ raw: 7, human: 5, holdoutFrom: 4, blocked: { 4: kind } });
			expect(book.store.currentTranslation(4, "eval")?.status).toBe("blocked");

			const { judge, rows, report } = await judgedReport(book);
			const row = rows.find((r) => r.rawIndex === 4);
			expect(row?.status).toBe("blocked");
			expect(row?.judge).not.toBeNull();
			expect(row?.judge).toMatchObject({
				kind: "failed",
				error: expect.stringContaining("not sent"),
			});
			expect(rows.find((r) => r.rawIndex === 5)?.judge).toMatchObject({ kind: "scored" });
			expect(judge.calls).toHaveLength(1);
			expect(judge.calls.some((c) => c.body.includes(rawChapter("zh", 4).text.trim()))).toBe(false);
			expect(report).toContain("## Judge failures");
			expect(report).toContain("- Raw 4: not sent");
		},
	);

	test("a group with a chapter missing notes is listed under Judge failures as not sent", async () => {
		const alignment = [1, 2, 3, 4].map(
			(i): AlignmentGroup => ({
				raw: { from: i, to: i === 4 ? 5 : i },
				human: { from: i, to: i },
				confidence: 1,
				method: "auto",
			}),
		);
		const ws = await evaluated({ raw: 5, human: 4, holdoutFrom: 4, alignment, withoutNotes: [5] });
		expect(["done", "flagged"]).toContain(ws.store.currentTranslation(4, "eval")?.status ?? "");
		expect(ws.store.currentTranslation(5, "eval")).toBeNull();

		const { judge, rows, report } = await judgedReport(ws);
		expect(rows.map((r) => r.rawIndex)).toEqual([4]);
		expect(rows[0]?.judge).toMatchObject({
			kind: "failed",
			error: expect.stringContaining("not sent"),
		});
		expect(judge.calls).toHaveLength(0);
		expect(report).toContain("## Judge failures");
		expect(report).toContain("- Raw 4–5: not sent");
	});

	test("a group whose first chapter has no row is listed once, by its other row", async () => {
		const alignment = [1, 2, 3, 4].map(
			(i): AlignmentGroup => ({
				raw: { from: i, to: i === 4 ? 5 : i },
				human: { from: i, to: i },
				confidence: 1,
				method: "auto",
			}),
		);
		const ws = await evaluated({
			raw: 5,
			human: 4,
			holdoutFrom: 4,
			alignment,
			withoutNotes: [4],
			blocked: { 5: "refused" },
		});
		expect(ws.store.currentTranslation(4, "eval")).toBeNull();
		expect(ws.store.currentTranslation(5, "eval")?.status).toBe("blocked");

		const { judge, rows, report } = await judgedReport(ws);
		expect(rows.map((r) => r.rawIndex)).toEqual([5]);
		expect(rows[0]?.judge).toMatchObject({ kind: "failed" });
		expect(judge.calls).toHaveLength(0);
		expect(report.match(/- Raw 4–5: not sent/g)).toHaveLength(1);
	});

	test("an unchecked group with no eval row is still listed under Judge failures", async () => {
		const ws = await evaluated({ raw: 6, human: 6, holdoutFrom: 4, withoutNotes: [4] });
		expect(ws.store.currentTranslation(4, "eval")).toBeNull();

		const { judge, rows, report } = await judgedReport(ws);
		expect(rows.map((r) => r.rawIndex)).not.toContain(4);
		expect(judge.calls.some((c) => c.body.includes(rawChapter("zh", 4).text.trim()))).toBe(false);
		expect(report).toContain("## Judge failures");
		expect(report).toContain("- Raw 4: not sent");
	});
});

test("eval: a row saved before the counter moved is pending again and its text reaches no judge", async () => {
	const ws = await evaluated({ raw: 7, human: 5, holdoutFrom: 4 });
	const bodyOf = (n: number) => {
		const row = ws.store.currentTranslation(n, "eval");
		const text = row?.status === "done" || row?.status === "flagged" ? row.text : "";
		return text.replace(/^# [^\n]*\n\n/, "");
	};
	const before = [bodyOf(4), bodyOf(5)];
	// A refused check on a training chapter, outside the holdout, makes every eval row stale.
	const notes = ws.store.getNotes(2);
	if (!notes) throw new Error("no notes");
	ws.store.saveNotes({ ...notes, contentFlags: { ...notes.contentFlags, checkRefused: true } });
	// Learn and prepass rebuild with the same results.
	const generation = ws.store.clearance();
	for (const n of ws.store.listNotes()) ws.store.saveNotes({ ...n, generation });
	const learned = ws.loadLearned();
	if (learned) ws.saveLearned(learned, generation);
	expect((await judgedReport(ws)).judge.calls).toHaveLength(0);

	const primary = createFakeEngine({
		id: "claude-api",
		respond: (request) => {
			const { title, text } = chapterInBody(request.body);
			const translated = cleanTranslation("zh", text, `Translated ${title}`);
			return { kind: "ok", text: translated.replace("at dawn", "at noon") };
		},
	});
	const step = translateStep(ws, providerOf(primary), 2, {
		purpose: "eval",
		range: null,
		limit: null,
		retryFlagged: false,
		choice: ws.config.translate,
	});
	expect(step.jobs.map((j) => j.rawIndex)).toEqual([4, 5]);
	for (const job of step.jobs) await step.worker(job, signal);
	const { judge, rows } = await judgedReport(ws);
	expect(judge.calls).toHaveLength(2);
	expect(rows.map((r) => r.judge?.kind)).toEqual(["scored", "scored"]);
	// The human translation is the same clean text, so only the machine section is compared.
	for (const machine of judge.calls.map((c) => c.body.split("## Machine translation")[1] ?? "")) {
		expect(machine).toContain("at noon");
		for (const text of before) expect(machine).not.toContain(text);
	}
});
