import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup } from "../core/types.ts";
import { EngineError } from "../engines/engine.ts";
import { createFakeEngine } from "../engines/fake.ts";
import { clearanceGate } from "../engines/gate.ts";
import { withManagedFiles } from "../store/index.ts";
import {
	evalStampPath,
	planJudge,
	releasedEvalRun,
	translateStep,
	withdrawEvalRecord,
	writeEvalReport,
} from "./index.ts";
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
			expect(book.store.latestTranslation(4, "eval")?.status).toBe("blocked");

			const { judge, rows, report } = await judgedReport(book);
			// A blocked chapter's row is never released, so the report holds no row for it (U22).
			expect(rows.map((r) => r.rawIndex)).not.toContain(4);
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
		expect(["done", "flagged"]).toContain(ws.store.latestTranslation(4, "eval")?.status ?? "");
		expect(ws.store.latestTranslation(5, "eval")).toBeNull();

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

	test("a group whose rows are all missing or blocked is listed once", async () => {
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
		expect(ws.store.latestTranslation(4, "eval")).toBeNull();
		expect(ws.store.latestTranslation(5, "eval")?.status).toBe("blocked");

		const { judge, rows, report } = await judgedReport(ws);
		// Raw 5's blocked row is never released, so the group has no row at all (U22).
		expect(rows).toEqual([]);
		expect(judge.calls).toHaveLength(0);
		expect(report.match(/- Raw 4–5: not sent/g)).toHaveLength(1);
	});

	test("an unchecked group with no eval row is still listed under Judge failures", async () => {
		const ws = await evaluated({ raw: 6, human: 6, holdoutFrom: 4, withoutNotes: [4] });
		expect(ws.store.latestTranslation(4, "eval")).toBeNull();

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
		const row = ws.store.latestTranslation(n, "eval");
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

const SCORES = JSON.stringify({ accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] });
const evalOptions = (ws: Workspace) => ({
	purpose: "eval" as const,
	range: null,
	limit: null,
	retryFlagged: false,
	choice: ws.config.translate,
});
const judgeChoice = (ws: Workspace) => ws.config.fallback ?? ws.config.translate;

// Every file under eval/, with its text.
function evalFiles(ws: Workspace): { path: string; text: string }[] {
	if (!existsSync(ws.paths.evalDir)) return [];
	return readdirSync(ws.paths.evalDir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return { path, text: readFileSync(path, "utf8") };
		});
}

test("U22: an eval row left stale after a flag reaches no row, finding, record or side file", async () => {
	// Chapter 5's first translation keeps a marker and a run of source text, which QC flags.
	const { ws, cleanup } = makeBook("zh", { raw: 7, human: 6, holdoutFrom: 4 });
	cleanups.push(cleanup);
	ws.store.startRun("test");
	const marked = createFakeEngine({
		id: "claude-api",
		respond: (request) => {
			const { title, text } = chapterInBody(request.body);
			const clean = cleanTranslation("zh", text, `Translated ${title}`);
			return {
				kind: "ok",
				text: title.includes("5") ? clean.replace("at dawn", "at OLDFIVE 玄冰剑玄冰剑") : clean,
			};
		},
	});
	const first = translateStep(ws, providerOf(marked), 1, evalOptions(ws));
	for (const job of first.jobs) await first.worker(job, signal);
	expect(ws.store.latestTranslation(5, "eval")?.status).toBe("flagged");

	// A refused check on training chapter 2 makes every eval row stale; learn and prepass rebuild.
	const notes = ws.store.getNotes(2);
	if (!notes) throw new Error("no notes");
	ws.store.saveNotes({ ...notes, contentFlags: { ...notes.contentFlags, checkRefused: true } });
	const generation = ws.store.clearance();
	for (const n of ws.store.listNotes()) ws.store.saveNotes({ ...n, generation });
	const learned = ws.loadLearned();
	if (learned) ws.saveLearned(learned, generation);

	// The eval again: chapter 5's job fails, so its row stays stale.
	ws.store.startRun("test");
	const failing = createFakeEngine({
		id: "claude-api",
		respond: (request) => {
			const { title, text } = chapterInBody(request.body);
			if (title.includes("5")) {
				return {
					kind: "error",
					error: new EngineError("transient", "down", { engine: "claude-api" }),
				};
			}
			return { kind: "ok", text: cleanTranslation("zh", text, `Translated ${title}`) };
		},
	});
	const again = translateStep(ws, providerOf(failing), 2, evalOptions(ws));
	expect(again.jobs.map((j) => j.rawIndex)).toEqual([4, 5, 6]);
	for (const job of again.jobs) await again.worker(job, signal).catch(() => undefined);
	expect(ws.store.latestTranslation(5, "eval")?.generation).not.toBe(generation);

	const { rows } = await writeEvalReport(ws, 2, {
		choice: ws.config.translate,
		judge: null,
		generation,
	});
	expect(rows.map((r) => r.rawIndex)).toEqual([4, 6]);
	const files = evalFiles(ws);
	expect(files.length).toBeGreaterThan(0);
	for (const { text } of files) {
		expect(text).not.toContain("OLDFIVE");
		expect(text).not.toContain("玄冰剑");
	}
	const published = releasedEvalRun(ws, 2);
	expect(published?.current).toBe(true);
	if (published?.current !== true) return;
	expect(published.report.chapters.map((c) => c.rawIndex)).toEqual([4, 6]);
});

describe("U25: a judge refusal naming minors publishes nothing", () => {
	// Holdout groups 4, 5 and 6, translated; the judge refuses the group of `refused` for minors.
	async function refusedJudge(refused: number) {
		const ws = await evaluated({ raw: 7, human: 6, holdoutFrom: 4 });
		ws.store.startRun("test");
		const judge = createFakeEngine({
			id: "openai-api",
			respond: (request) =>
				request.body.includes(rawChapter("zh", refused).text.trim())
					? { kind: "refusal", category: "involves a minor" }
					: { kind: "ok", text: SCORES },
		});
		const report = writeEvalReport(ws, 2, {
			choice: ws.config.translate,
			judge: {
				engines: clearanceGate(providerOf(judge), ws.store, 0),
				choice: judgeChoice(ws),
				signal,
			},
			generation: ws.store.clearance(),
		});
		await expect(report).rejects.toMatchObject({ kind: "clearance-changed" });
		return { ws, judge };
	}

	test("on the last judge call", async () => {
		const { ws, judge } = await refusedJudge(6);
		expect(judge.calls).toHaveLength(3);
		expect(evalFiles(ws)).toEqual([]);
		expect(releasedEvalRun(ws, 2)).toBeNull();
	});

	test("on a judge call in the middle: no later call is made", async () => {
		const { ws, judge } = await refusedJudge(5);
		expect(judge.calls).toHaveLength(2);
		expect(evalFiles(ws)).toEqual([]);
	});
});

describe("U30: the judge plan counts what the report judges", () => {
	const group45: AlignmentGroup[] = [1, 2, 3, 4].map((i) => ({
		raw: { from: i, to: i === 4 ? 5 : i },
		human: { from: i, to: i },
		confidence: 1,
		method: "auto",
	}));

	// Chapter 5's notes are clean but stale, so the eval leaves it out until a prepass.
	function staleFive(ws: Workspace) {
		const notes = ws.store.getNotes(5);
		if (!notes) throw new Error("no notes");
		ws.store.saveNotes({ ...notes, generation: 0 });
	}

	test("a two-chapter group whose last chapter has no row and is not translated: no call", async () => {
		const { ws, cleanup } = makeBook("zh", {
			raw: 5,
			human: 4,
			holdoutFrom: 4,
			alignment: group45,
		});
		cleanups.push(cleanup);
		staleFive(ws);
		const step = translateStep(ws, providerOf(createFakeEngine()), 1, evalOptions(ws));
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([4]);
		expect(step.needsPrepass).toEqual([5]);
		const plan = planJudge(ws, { choice: ws.config.translate, judge: judgeChoice(ws), step });
		expect(plan.calls).toBe(0);
		expect(plan.groups).toEqual({ eligible: 0, scored: 0 });
	});

	const fixtures: [string, () => Workspace][] = [
		["three one-chapter groups", () => makeBook("zh", { raw: 7, human: 6, holdoutFrom: 4 }).ws],
		[
			"a blocked chapter",
			() => makeBook("zh", { raw: 7, human: 6, holdoutFrom: 4, blocked: { 5: "minors" } }).ws,
		],
		[
			"an unchecked chapter",
			() => makeBook("zh", { raw: 7, human: 6, holdoutFrom: 4, withoutNotes: [5] }).ws,
		],
		[
			"a two-chapter group with stale notes",
			() => {
				const ws = makeBook("zh", { raw: 5, human: 4, holdoutFrom: 4, alignment: group45 }).ws;
				staleFive(ws);
				return ws;
			},
		],
	];

	test.each(fixtures)(
		"%s: planned calls equal the calls the report makes, twice",
		async (_, make) => {
			const ws = make();
			cleanups.push(() => ws.close());
			for (const run of [1, 2]) {
				ws.store.startRun("test");
				const primary = createFakeEngine({
					id: "claude-api",
					respond: (request) => {
						const { title, text } = chapterInBody(request.body);
						return { kind: "ok", text: cleanTranslation("zh", text, `Translated ${title}`) };
					},
				});
				const step = translateStep(ws, providerOf(primary), run, evalOptions(ws));
				const plan = planJudge(ws, { choice: ws.config.translate, judge: judgeChoice(ws), step });
				for (const job of step.jobs) await step.worker(job, signal).catch(() => undefined);
				const judge = createFakeEngine({
					id: "openai-api",
					respond: () => ({ kind: "ok", text: SCORES }),
				});
				await writeEvalReport(ws, run, {
					choice: ws.config.translate,
					judge: { engines: providerOf(judge), choice: judgeChoice(ws), signal },
					generation: ws.store.clearance(),
				});
				expect(judge.calls).toHaveLength(plan.calls);
				expect(plan.groups.eligible - plan.groups.scored).toBe(plan.calls);
			}
		},
	);
});

test("U38: a round-2 stamp is withdrawn down to its chapters' numbers and still reads as older", async () => {
	const { ws, cleanup } = makeBook("zh", { raw: 2, human: 1 });
	cleanups.push(cleanup);
	const numbers = {
		rawIndex: 1,
		status: "done",
		engine: "claude-api",
		model: "claude-opus-5-5",
		costUsd: 0.2,
		costIsEstimate: false,
	} as const;
	const path = evalStampPath(ws.paths.evalDir, 3);
	mkdirSync(ws.paths.evalDir, { recursive: true });
	const stamp = { ...numbers, text: "Old text.", problems: ["Old problem."], warnings: [] };
	writeFileSync(path, JSON.stringify({ generation: 0, chapters: [stamp] }));

	// A round-2 stamp is withdrawn once Tsuzuki has recorded it as its own, with its hash.
	const file = {
		path: "eval/report-3.json",
		kind: "eval-record",
		runId: 3,
		rawIndex: null,
		sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
	} as const;
	ws.store.recordFile(file);
	expect(await withManagedFiles(ws, () => withdrawEvalRecord(ws, file))).toBe(false);
	const record = readFileSync(path, "utf8");
	expect(record).not.toContain("Old text.");
	expect(record).not.toContain("Old problem.");
	expect(releasedEvalRun(ws, 3)).toEqual({
		current: false,
		reason: "it was made by an older Tsuzuki",
		facts: null,
		chapters: [numbers],
	});
});

describe("round 5", () => {
	test("U58: an invalid verdict is saved, so a rerun with the same prompt does not pay again", async () => {
		const ws = await evaluated({ raw: 7, human: 6, holdoutFrom: 4 });
		const judgeOf = () =>
			createFakeEngine({
				id: "openai-api",
				// Billed, but not the verdict's shape.
				respond: () => ({ kind: "ok", text: JSON.stringify({ accuracy: 9 }) }),
			});
		const report = (judge: ReturnType<typeof judgeOf>, run: number) =>
			writeEvalReport(ws, run, {
				choice: ws.config.translate,
				judge: { engines: providerOf(judge), choice: judgeChoice(ws), signal },
				generation: ws.store.clearance(),
			});
		ws.store.startRun("test");
		const first = judgeOf();
		const { rows } = await report(first, 2);
		expect(first.calls).toHaveLength(3);
		expect(rows.every((r) => r.judge?.kind === "failed")).toBe(true);

		// The plan counts the settled groups as judged, and the rerun calls nothing.
		const step = translateStep(ws, providerOf(createFakeEngine()), 3, evalOptions(ws));
		expect(
			planJudge(ws, { choice: ws.config.translate, judge: judgeChoice(ws), step }),
		).toMatchObject({ calls: 0, groups: { eligible: 3, scored: 3 } });
		ws.store.startRun("test");
		const second = judgeOf();
		const again = await report(second, 3);
		expect(second.calls).toHaveLength(0);
		expect(again.rows.map((r) => r.judge)).toEqual(rows.map((r) => r.judge));
	});
});
