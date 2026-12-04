import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { Workspace } from "../core/store.ts";
import type { GlossaryEntry, Term } from "../core/types.ts";
import { EngineError, type EngineRequest } from "../engines/engine.ts";
import type { FakeReply } from "../engines/fake.ts";
import { clearanceGate } from "../engines/gate.ts";
import { createRunController } from "../run/controller.ts";
import {
	learnStep,
	NOTES_SCHEMA,
	prepassStep,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "./index.ts";
import { contentCheck } from "./prepass.ts";
import { fakeProvider, LANGUAGES, oneToOneBook, runStep, tempWorkspace } from "./test-books.ts";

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
	workspace.saveLearned(
		{ glossary: { version: 1, sourceLang: "zh", entries: [wangMing] } },
		workspace.store.clearance(),
	);
	workspace.store.setHoldout(9);
});
// Extra workspaces a test makes for itself.
const cleanups: (() => void)[] = [];
afterEach(() => {
	cleanup();
	for (const done of cleanups.splice(0)) done();
});

const signal = new AbortController().signal;

describe("prepassStep", () => {
	test("notes every chapter in range, skips noted ones and adds new terms as provisional", async () => {
		workspace.store.saveNotes({
			rawIndex: 6,
			summary: "already done",
			terms: [],
			contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: false },
			model: "claude-haiku-5-5",
			generation: workspace.store.clearance(),
			promptHash: null,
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
			generation: workspace.store.clearance(),
			promptHash: expect.stringMatching(/^[0-9a-f]{64}$/),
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
		const save = (rawIndex: number, generation: number | null, flagged = false) =>
			workspace.store.saveNotes({
				rawIndex,
				summary: `old ${rawIndex}`,
				terms: [],
				contentFlags: { ...clean, minorsInSexualContent: flagged },
				model: "claude-haiku-5-5",
				generation,
				promptHash: null,
			});
		const now = workspace.store.clearance();
		save(2, now, true); // flagged: never asked again
		save(5, now); // current: done
		save(6, now - 1); // stale: built before the generation moved
		save(7, null); // saved before schema 3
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
		const { engines } = fakeProvider(
			{
				respond: (): FakeReply => ({
					kind: "refusal",
					category: "sexual content involving minors",
				}),
			},
			workspace.store,
		);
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
		const check = contentCheck(
			workspace,
			fake,
			workspace.store.startRun("learn"),
			workspace.store.clearance(),
		);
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

describe("prepass under the clearance generation", () => {
	const reply = (terms: Term[], minors = false) =>
		JSON.stringify({
			summary: "Notes.",
			terms,
			contentFlags: { sexualContent: minors ? "explicit" : "none", minorsInSexualContent: minors },
		});
	const chapterOf = (request: EngineRequest) => Number(/^Chapter (\d+):/.exec(request.body)?.[1]);
	// Clean notes with `notesTerms` of each chapter, `termsFor` of each learn group, a style
	// guide, and a voice per character asked for.
	const responder =
		(
			notesTerms: (rawIndex: number) => Term[] = () => [],
			termsFor: (rawFrom: number) => Term[] = () => LANGUAGES.zh.terms,
		) =>
		(request: EngineRequest): FakeReply => {
			if (request.json === NOTES_SCHEMA) {
				return { kind: "ok", text: reply(notesTerms(chapterOf(request))) };
			}
			if (request.json === TERMS_SCHEMA) {
				const rawFrom = Number(/^Source chapters (\d+)/.exec(request.body)?.[1]);
				return { kind: "ok", text: JSON.stringify({ terms: termsFor(rawFrom) }) };
			}
			if (request.json === STYLE_SCHEMA) {
				return { kind: "ok", text: '{"styleGuide":"Plain.","examples":[]}' };
			}
			if (request.json === VOICES_SCHEMA) {
				const sources = [...request.body.matchAll(/^## (\S+) →/gmu)].map((m) => m[1]);
				const voices = sources.map((source) => ({ source, name: "Someone", voice: "Blunt." }));
				return { kind: "ok", text: JSON.stringify({ voices }) };
			}
			throw new Error(`unexpected request ${request.purpose}`);
		};
	const learn = (ws: Workspace, respond: ReturnType<typeof responder>) => {
		const { fake, engines } = fakeProvider({ respond });
		return runStep(learnStep(ws, engines, ws.store.startRun("learn"), { holdout: 2 })).then(
			() => fake,
		);
	};
	const prepass = (
		ws: Workspace,
		respond: ReturnType<typeof responder>,
		range = { from: 11, to: 14 },
	) => {
		const { fake, engines } = fakeProvider({ respond });
		return runStep(prepassStep(ws, engines, ws.store.startRun("prepass"), range)).then(() => fake);
	};
	const flag = (ws: Workspace, rawIndex: number) => {
		const notes = ws.store.getNotes(rawIndex);
		if (!notes) throw new Error(`no notes for raw chapter ${rawIndex}`);
		ws.store.saveNotes({
			...notes,
			contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
		});
	};
	const sent = (request: EngineRequest) => `${request.prefix}\n${request.body}`;

	test("A18: a training chapter flagged during a backoff stops the prepass with no retry", async () => {
		await learn(workspace, responder());
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.rendering)).toContain(
			"Wang Ming",
		);
		const transient = new EngineError("transient", "reset", { engine: "claude-api" });
		const { fake, engines } = fakeProvider({
			respond: (request, call) => {
				if (call > 0) return responder()(request);
				flag(workspace, 3);
				return { kind: "error", error: transient };
			},
		});
		const gated = clearanceGate(engines, workspace.store, 0);
		const step = prepassStep(workspace, gated, workspace.store.startRun("prepass"), {
			from: 11,
			to: 12,
		});
		expect(step.jobs.map((j) => j.id)).toEqual(["raw:11", "raw:12"]);
		for (const job of step.jobs) {
			await expect(step.worker(job, signal)).rejects.toMatchObject({
				kind: "clearance-changed",
				message: "raw chapter 3 was flagged for sexual content involving minors",
			});
		}
		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]?.prefix).toContain("Wang Ming");
	});

	test("A22: a prepass needs a current bundle, and merges a flagged chapter's alias as its own entry", async () => {
		// Group 3 alone names H, with alias 甲.
		const h: Term = {
			source: "秘名",
			rendering: "Hidden",
			type: "character",
			gender: "male",
			aliases: ["甲"],
		};
		const termsFor = (rawFrom: number) =>
			rawFrom === 3 ? [...LANGUAGES.zh.terms, h] : LANGUAGES.zh.terms;
		await learn(
			workspace,
			responder(() => [], termsFor),
		);
		expect(
			workspace.loadLearned()?.glossary.entries.find((e) => e.source === h.source)?.origin,
		).toBe("human");
		flag(workspace, 3);
		const before = readFileSync(workspace.paths.glossary, "utf8");
		const { engines } = fakeProvider({ respond: responder() });
		expect(() => prepassStep(workspace, engines, 1, null)).toThrow(
			/out of date: raw chapter 3 was flagged/,
		);
		expect(readFileSync(workspace.paths.glossary, "utf8")).toBe(before);

		await learn(
			workspace,
			responder(() => [], termsFor),
		);
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.source)).not.toContain(h.source);
		const jia: Term = {
			source: "甲",
			rendering: "Jia",
			type: "character",
			gender: "male",
			aliases: [],
		};
		const fake = await prepass(
			workspace,
			responder((n) => (n === 11 ? [jia] : [])),
		);
		for (const call of fake.calls) expect(sent(call)).not.toContain(h.rendering);
		const entries = workspace.loadLearned()?.glossary.entries ?? [];
		expect(entries.map((e) => e.source)).not.toContain(h.source);
		expect(entries.find((e) => e.source === "甲")).toMatchObject({
			rendering: "Jia",
			origin: "prepass",
			status: "provisional",
		});
	});

	test("restamp: notes whose prompt is unchanged are made current without a call", async () => {
		const { workspace: ws, cleanup: done } = tempWorkspace("zh");
		cleanups.push(done);
		oneToOneBook(ws, 10, 22);
		await learn(ws, responder());
		const twenty = { from: 11, to: 30 };
		await prepass(ws, responder(), { from: 11, to: 32 });
		const current = () =>
			ws.store.listNotes(twenty).filter((n) => n.generation === ws.store.clearance()).length;
		expect(current()).toBe(20);

		// A flag outside training and outside the span; learn replays its cached replies.
		flag(ws, 31);
		expect(current()).toBe(0);
		expect((await learn(ws, responder())).calls).toHaveLength(0);
		expect((await prepass(ws, responder(), twenty)).calls).toHaveLength(0);
		expect(current()).toBe(20);

		// Another flag, then a hand-changed human rendering: every prompt changes.
		flag(ws, 32);
		await learn(ws, responder());
		const glossary = JSON.parse(readFileSync(ws.paths.glossary, "utf8"));
		for (const entry of glossary.entries)
			if (entry.source === "王明") entry.rendering = "King Ming";
		writeFileSync(ws.paths.glossary, JSON.stringify(glossary));
		expect((await prepass(ws, responder(), twenty)).calls).toHaveLength(20);
		expect(current()).toBe(20);
	});

	test("restamp: notes learn checked with an empty glossary are made current without a call", async () => {
		const { workspace: ws, cleanup: done } = tempWorkspace("zh");
		cleanups.push(done);
		oneToOneBook(ws, 10, 4);
		await learn(ws, responder());
		const training = { from: 4, to: 8 };
		const current = () =>
			ws.store.listNotes(training).filter((n) => n.generation === ws.store.clearance()).length;
		expect(current()).toBe(5);

		// Learn sent these with no bundle current; the prepass would now send the human glossary.
		await prepass(ws, responder(), { from: 14, to: 14 });
		flag(ws, 14);
		await learn(ws, responder());
		expect((await prepass(ws, responder(), training)).calls).toHaveLength(0);
		expect(current()).toBe(5);
	});

	test("a re-asked chapter that comes back flagged raises the generation and pauses the run", async () => {
		await learn(workspace, responder());
		await prepass(workspace, responder(), { from: 11, to: 13 });
		flag(workspace, 3);
		await learn(workspace, responder());
		// The owner edits the glossary, so the prepass asks every stale chapter again.
		const glossary = JSON.parse(readFileSync(workspace.paths.glossary, "utf8"));
		for (const entry of glossary.entries)
			if (entry.source === "王明") entry.rendering = "King Ming";
		writeFileSync(workspace.paths.glossary, JSON.stringify(glossary));
		const generation = workspace.store.clearance();
		const { fake, engines } = fakeProvider({
			respond: (request) => ({ kind: "ok", text: reply([], chapterOf(request) === 11) }),
		});
		const step = prepassStep(workspace, clearanceGate(engines, workspace.store, 0), 1, {
			from: 11,
			to: 13,
		});
		expect(step.jobs).toHaveLength(3);
		const controller = createRunController({
			...step,
			concurrency: 1,
			budgetUsd: null,
			spentBeforeUsd: 0,
			maxAttempts: 2,
		});
		const run = controller.start();
		for (let i = 0; i < 200 && controller.snapshot().state.kind !== "paused"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(controller.snapshot().state).toMatchObject({
			kind: "paused",
			reason: { kind: "engine", error: "clearance-changed" },
		});
		controller.stop();
		await run;
		expect(workspace.store.clearance()).toBe(generation + 1);
		expect(workspace.store.clearanceReason()).toBe(
			"raw chapter 11 was flagged for sexual content involving minors",
		);
		expect(fake.calls.map(chapterOf)).toEqual([11]);
	});
});
