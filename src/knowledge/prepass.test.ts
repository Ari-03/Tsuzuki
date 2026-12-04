import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Workspace } from "../core/store.ts";
import type { GlossaryEntry } from "../core/types.ts";
import { EngineError } from "../engines/engine.ts";
import type { FakeReply } from "../engines/fake.ts";
import { NOTES_SCHEMA, prepassStep } from "./index.ts";
import { contentCheck } from "./prepass.ts";
import { fakeProvider, oneToOneBook, runStep, tempWorkspace } from "./test-books.ts";

const wangMing: GlossaryEntry = {
	source: "王明",
	rendering: "Wang Ming",
	type: "character",
	gender: "male",
	aliases: [],
	status: "locked",
	origin: "human",
	acceptedRenderings: [],
	reading: null,
	allowShort: false,
	chapterCount: 8,
	firstSeen: 1,
	note: null,
	basis: [],
};

const notesReply = JSON.stringify({
	summary: " Wang Ming trains with his master. ",
	terms: [
		{ source: "王明", rendering: "Wang M.", type: "character", gender: "male", aliases: [] },
		{ source: "师父", rendering: "Master", type: "title", gender: "male", aliases: [] },
	],
	contentFlags: { sexualContent: "none", minorsInSexualContent: false },
});

let workspace: Workspace;
let cleanup: () => void;
beforeEach(() => {
	({ workspace, cleanup } = tempWorkspace("zh"));
	// 10 translated chapters, 4 untranslated; holdout starts at raw 9.
	oneToOneBook(workspace, 10, 4);
	workspace.saveLearned({ glossary: { version: 1, sourceLang: "zh", entries: [wangMing] } });
	workspace.store.setMeta("holdout_raw_from", "9");
});
afterEach(() => cleanup());

const signal = new AbortController().signal;

describe("prepassStep", () => {
	test("notes every chapter in range, skips noted ones and adds new terms as provisional", async () => {
		workspace.store.saveNotes({
			rawIndex: 6,
			summary: "already done",
			terms: [],
			contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: false },
			model: "claude-haiku-5-5",
			basis: [],
		});
		const { fake, engines } = fakeProvider({ respond: () => ({ kind: "ok", text: notesReply }) });
		const step = prepassStep(workspace, engines, workspace.store.startRun("prepass"), null);

		// Default range: 9 - 5 summaries = 4, through the last raw chapter (14); 6 is already noted.
		expect(step.jobs.map((j) => j.id)).toEqual(
			[4, 5, 7, 8, 9, 10, 11, 12, 13, 14].map((n) => `raw:${n}`),
		);
		expect(step.primeFirst).toBe(true);
		await runStep(step);

		expect(fake.calls).toHaveLength(10);
		const [firstCall] = fake.calls;
		for (const call of fake.calls) {
			expect(call.purpose).toBe("prepass");
			expect(call.json).toBe(NOTES_SCHEMA);
			expect(call.prefix).toContain("王明 → Wang Ming (character, male)");
			expect(call.prefix).toBe(firstCall?.prefix ?? "");
		}
		expect(fake.calls[0]?.body).toContain(workspace.store.getChapter("raw", 4)?.text ?? "-");

		const notes = workspace.store.listNotes();
		expect(notes.map((n) => n.rawIndex)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
		expect(notes.find((n) => n.rawIndex === 6)?.summary).toBe("already done");
		expect(notes.find((n) => n.rawIndex === 4)).toMatchObject({
			summary: "Wang Ming trains with his master.",
			model: "claude-haiku-5-5",
			basis: [{ from: 4, to: 4 }],
		});
		const [spend] = workspace.store.spendByPurpose();
		expect(spend).toMatchObject({ purpose: "prepass", calls: 10 });

		// Only notes from the holdout start (9) on are merged: training chapters keep the human renderings.
		const entries = workspace.loadLearned()?.glossary.entries ?? [];
		expect(entries.find((e) => e.source === "王明")).toEqual(wangMing);
		expect(entries.find((e) => e.source === "师父")).toMatchObject({
			rendering: "Master",
			status: "provisional",
			origin: "prepass",
			chapterCount: 6,
			firstSeen: 9,
		});
	});

	test("clean notes whose summary is withheld are asked again; flagged notes are not", async () => {
		const clean = {
			sexualContent: "none",
			minorsInSexualContent: false,
			checkRefused: false,
		} as const;
		const save = (
			rawIndex: number,
			basis: { from: number; to: number }[] | null,
			flagged = false,
		) =>
			workspace.store.saveNotes({
				rawIndex,
				summary: `old ${rawIndex}`,
				terms: [],
				contentFlags: { ...clean, minorsInSexualContent: flagged },
				model: "claude-haiku-5-5",
				basis,
			});
		save(2, [{ from: 2, to: 2 }], true); // flagged: never asked again
		save(5, [{ from: 5, to: 5 }]); // cleared: done
		save(6, [
			{ from: 6, to: 6 },
			{ from: 2, to: 2 },
		]); // built from flagged chapter 2's entry
		save(7, null); // saved before notes had a basis
		const { engines } = fakeProvider({ respond: () => ({ kind: "ok", text: notesReply }) });
		const step = prepassStep(workspace, engines, workspace.store.startRun("prepass"), {
			from: 2,
			to: 8,
		});
		expect(step.jobs.map((j) => j.id)).toEqual(["raw:3", "raw:4", "raw:6", "raw:7", "raw:8"]);
		await runStep(step);
		expect(workspace.store.getNotes(6)?.summary).toBe("Wang Ming trains with his master.");
		expect(workspace.store.getNotes(2)?.summary).toBe("old 2");
	});

	test("a refused check blocks the chapter, is billed once and is not asked again", async () => {
		const { fake, engines } = fakeProvider({
			respond: (request): FakeReply =>
				request.body.startsWith("Chapter 12:")
					? { kind: "refusal" }
					: { kind: "ok", text: notesReply },
		});
		const step = prepassStep(workspace, engines, workspace.store.startRun("prepass"), {
			from: 11,
			to: 13,
		});
		const marks = [];
		for (const job of step.jobs) marks.push((await step.worker(job, signal)).mark);
		expect(marks).toEqual(["done", "refused", "done"]);
		expect(workspace.store.getNotes(12)).toMatchObject({
			summary: "",
			terms: [],
			contentFlags: { minorsInSexualContent: false, checkRefused: true },
		});
		expect(workspace.store.spendByPurpose()).toEqual([
			expect.objectContaining({ purpose: "prepass", calls: 3 }),
		]);
		const again = prepassStep(workspace, engines, workspace.store.startRun("prepass"), {
			from: 11,
			to: 13,
		});
		expect(again.jobs).toEqual([]);
		expect(fake.calls).toHaveLength(3);
	});

	test("a refusal that names minors sets the minors flag", async () => {
		const { engines } = fakeProvider({
			respond: (): FakeReply => ({ kind: "refusal", category: "sexual content involving minors" }),
		});
		const step = prepassStep(workspace, engines, workspace.store.startRun("prepass"), {
			from: 12,
			to: 12,
		});
		const [job] = step.jobs;
		if (!job) throw new Error("no jobs");
		expect((await step.worker(job, signal)).mark).toBe("refused");
		expect(workspace.store.getNotes(12)?.contentFlags).toMatchObject({
			minorsInSexualContent: true,
			checkRefused: false,
		});
	});

	test("terms from a chapter flagged for minors never reach the glossary", async () => {
		const flaggedReply = JSON.stringify({
			summary: "Flagged.",
			terms: [
				{ source: "禁词", rendering: "Banned", type: "place", gender: "unknown", aliases: [] },
			],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
		});
		const { engines } = fakeProvider({
			respond: (request): FakeReply => ({
				kind: "ok",
				text: request.body.startsWith("Chapter 12:") ? flaggedReply : notesReply,
			}),
		});
		await runStep(
			prepassStep(workspace, engines, workspace.store.startRun("prepass"), { from: 11, to: 13 }),
		);
		expect(workspace.store.getNotes(12)?.terms.map((t) => t.source)).toEqual(["禁词"]);
		const entries = workspace.loadLearned()?.glossary.entries ?? [];
		expect(entries.map((e) => e.source)).not.toContain("禁词");
		expect(entries.map((e) => e.source)).toContain("师父");
	});

	test("checkRange checks every unchecked chapter, even after a refused one", async () => {
		const { fake } = fakeProvider({
			respond: (request): FakeReply =>
				request.body.startsWith("Chapter 11:")
					? { kind: "refusal" }
					: { kind: "ok", text: notesReply },
		});
		const check = contentCheck(workspace, fake, workspace.store.startRun("learn"));
		await check.checkRange({ from: 11, to: 13 }, signal);
		expect(fake.calls).toHaveLength(3);
		expect([11, 12, 13].map((n) => workspace.store.getNotes(n) !== null)).toEqual([
			true,
			true,
			true,
		]);
	});

	test("an explicit range limits the jobs", () => {
		const { engines } = fakeProvider();
		const step = prepassStep(workspace, engines, 1, { from: 12, to: 13 });
		expect(step.jobs.map((j) => j.id)).toEqual(["raw:12", "raw:13"]);
	});

	test("a worker propagates credit-exhausted and saves nothing", async () => {
		const { engines } = fakeProvider({
			respond: (): FakeReply => ({
				kind: "error",
				error: new EngineError("credit-exhausted", "Your credit balance is too low", {
					engine: "claude-api",
				}),
			}),
		});
		const step = prepassStep(workspace, engines, workspace.store.startRun("prepass"), null);
		const [job] = step.jobs;
		if (!job) throw new Error("no jobs");
		await expect(step.worker(job, new AbortController().signal)).rejects.toMatchObject({
			kind: "credit-exhausted",
		});
		expect(workspace.store.listNotes()).toEqual([]);
		expect(workspace.store.totalSpendUsd()).toBe(0);
	});

	test("building with an unavailable engine throws the reason", () => {
		const engines = () =>
			({ kind: "unavailable", id: "openai-api", reason: "OPENAI_API_KEY is not set" }) as const;
		expect(() => prepassStep(workspace, engines, 1, null)).toThrow(/OPENAI_API_KEY is not set/);
	});
});
