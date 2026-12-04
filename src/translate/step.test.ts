import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup, ModelChoice, NovelConfig, SourceLang, Term } from "../core/types.ts";
import { refusalKey, requestFor } from "../engines/call.ts";
import { EngineError, type EngineProvider, type EngineRequest } from "../engines/engine.ts";
import { createFakeEngine, type FakeReply } from "../engines/fake.ts";
import { clearanceGate } from "../engines/gate.ts";
import {
	isClean,
	isSendable,
	learnStep,
	prepassStep,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "../knowledge/index.ts";
import { createRunController, RunHalted } from "../run/controller.ts";
import { type ChapterJob, releasedEvalRun, translateStep, writeEvalReport } from "./index.ts";
import {
	chapterInBody,
	cleanTranslation,
	learnedFor,
	makeBook,
	providerOf,
	rawChapter,
	TERMS,
} from "./test-book.ts";

const signal = new AbortController().signal;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function book(
	lang: SourceLang,
	options: {
		raw: number;
		human: number;
		holdoutFrom?: number;
		config?: (c: NovelConfig) => NovelConfig;
		withoutNotes?: number[];
		blocked?: Record<number, "minors" | "refused">;
		alignment?: AlignmentGroup[];
		rawText?: (index: number, text: string) => string;
	},
) {
	const { ws, cleanup } = makeBook(lang, options);
	cleanups.push(cleanup);
	// Translations reference runs; the tests use run ids 1 to 3.
	for (let i = 0; i < 3; i++) ws.store.startRun("test");
	return ws;
}

// Replies with a clean translation of the chapter in the request, transformed by `edit`.
const translating =
	(lang: SourceLang, edit: (text: string) => FakeReply = (text) => ({ kind: "ok", text })) =>
	(request: EngineRequest): FakeReply => {
		const { title, text } = chapterInBody(request.body);
		return edit(cleanTranslation(lang, text, `Translated chapter ${title.replace(/\D/g, "")}`));
	};

const primaryFake = (lang: SourceLang, edit?: (text: string) => FakeReply) =>
	createFakeEngine({ id: "claude-api", respond: translating(lang, edit) });
const fallbackFake = (lang: SourceLang, edit?: (text: string) => FakeReply) =>
	createFakeEngine({ id: "openai-api", respond: translating(lang, edit) });

const translateOptions = (
	ws: Workspace,
	overrides: { retryFlagged?: boolean; retryRefused?: boolean } = {},
) => ({
	purpose: "translate" as const,
	range: null,
	limit: null,
	retryFlagged: overrides.retryFlagged ?? false,
	retryRefused: overrides.retryRefused ?? false,
	choice: ws.config.translate,
});

// Runs the step's first job directly through its worker.
async function runFirst(ws: Workspace, step: Step<ChapterJob>) {
	const job = step.jobs[0];
	if (!job) throw new Error("no jobs");
	const result = await step.worker(job, signal);
	return { job, result, saved: ws.store.latestTranslation(job.rawIndex, "translate") };
}

// Clean notes for the chapter in a content-check request: its usual summary and `terms`.
const noting =
	(terms: (rawIndex: number) => Term[] = () => []) =>
	(request: EngineRequest): FakeReply => {
		const n = Number(/^Chapter (\d+):/.exec(request.body)?.[1]);
		const contentFlags = { sexualContent: "none", minorsInSexualContent: false };
		const notes = { summary: `Summary of chapter ${n}.`, terms: terms(n), contentFlags };
		return { kind: "ok", text: JSON.stringify(notes) };
	};

// Learns for real, keeping the saved holdout, with `termsFor` as each group's terms reply.
async function relearn(ws: Workspace, termsFor: (group: number) => Term[] = () => []) {
	const learner = createFakeEngine({
		respond: (request) => {
			if (request.json === TERMS_SCHEMA) {
				const group = Number(/^Source chapters (\d+)/.exec(request.body)?.[1]);
				return { kind: "ok", text: JSON.stringify({ terms: termsFor(group) }) };
			}
			if (request.json === STYLE_SCHEMA) {
				return { kind: "ok", text: '{"styleGuide":"STYLE FROM TRAINING.","examples":[]}' };
			}
			const voices = [...request.body.matchAll(/^## (\S+) → (.+) \(/gmu)].map((m) => ({
				source: m[1],
				name: m[2],
				voice: `Voice of ${m[2]}.`,
			}));
			return { kind: "ok", text: JSON.stringify({ voices }) };
		},
	});
	const from = Number(ws.store.getMeta("holdout_raw_from"));
	const held = ws.store.getAlignment().filter((g) => g.raw && g.human && g.raw.from >= from);
	const step = learnStep(ws, providerOf(learner), 1, { holdout: from > 0 ? held.length : 0 });
	for (const job of step.jobs) await step.worker(job, signal);
	await step.finish?.(signal);
	return learner;
}

// `tsuzuki learn`, then `tsuzuki prepass` over every raw chapter, after the generation moved.
async function rebuild(ws: Workspace, termsFor?: (group: number) => Term[]) {
	const learner = await relearn(ws, termsFor);
	const cheap = createFakeEngine({ respond: noting() });
	const range = { from: 1, to: ws.store.chapterCount("raw") };
	const step = prepassStep(ws, providerOf(cheap), 1, range);
	for (const job of step.jobs) await step.worker(job, signal);
	await step.finish?.(signal);
	return [...learner.calls, ...cheap.calls];
}

// Stamps the bundle and the clean notes of `chapters` (all by default) current, as learn and a
// prepass do when nothing they built changed.
function restamp(ws: Workspace, chapters?: number[]) {
	const generation = ws.store.clearance();
	for (const notes of ws.store.listNotes()) {
		if (!isClean(notes) || !(chapters?.includes(notes.rawIndex) ?? true)) continue;
		ws.store.saveNotes({ ...notes, generation });
	}
	const learned = ws.loadLearned();
	if (learned) ws.saveLearned(learned, generation);
}

// Replaces chapter `n`'s note terms.
function setTerms(ws: Workspace, n: number, terms: Term[]) {
	const notes = ws.store.getNotes(n);
	if (!notes) throw new Error(`no notes for chapter ${n}`);
	ws.store.saveNotes({ ...notes, terms });
}

describe.each(["zh", "ko", "ja"] as const)("%s", (lang) => {
	test("a clean translation is saved as done with its file and ledger rows", async () => {
		const ws = book(lang, { raw: 6, human: 3 });
		const primary = primaryFake(lang);
		const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([4, 5, 6]);
		expect(step.primeFirst).toBe(true);
		expect(step.jobs.every((j) => j.estimateUsd > 0)).toBe(true);

		const { result, saved } = await runFirst(ws, step);
		expect(result.mark).toBe("done");
		expect(saved?.status).toBe("done");
		expect(saved?.status === "done" && saved.findings.filter((f) => f.severity === "flag")).toEqual(
			[],
		);
		const file = join(ws.paths.chaptersDir, "0004.md");
		expect(existsSync(file)).toBe(true);
		expect(readFileSync(file, "utf8")).toStartWith("# Translated ");
		const ledger = ws.store.spendByPurpose();
		expect(ledger).toHaveLength(1);
		expect(ledger[0]?.calls).toBe(primary.calls.length);
		expect(result.costUsd).toBeGreaterThan(0);
		expect(result.costUsd).toBeCloseTo(ws.store.totalSpendUsd(), 12);
		expect(saved?.costUsd).toBeCloseTo(result.costUsd, 12);
		expect(saved?.attempts).toBe(1);
	});

	test("leftover CJK and a missing locked rendering are flagged with the text kept", async () => {
		const [core] = TERMS[lang];
		const ws = book(lang, { raw: 5, human: 3 });
		const cjk = primaryFake(lang, (text) => ({ kind: "ok", text: `${text} ${core[0]}` }));
		const first = await runFirst(ws, translateStep(ws, providerOf(cjk), 1, translateOptions(ws)));
		expect(first.result.mark).toBe("flagged");
		expect(first.saved?.status === "flagged" && first.saved.findings.map((f) => f.check)).toContain(
			"leftover-cjk",
		);
		expect(first.saved?.status === "flagged" && first.saved.text).toContain(core[0]);

		const missing = primaryFake(lang, (text) => ({
			kind: "ok",
			text: text.replace(core[1], "Someone"),
		}));
		const second = await runFirst(
			ws,
			translateStep(ws, providerOf(missing), 1, translateOptions(ws)),
		);
		expect(second.job.rawIndex).toBe(5);
		expect(second.saved?.status === "flagged" && second.saved.findings).toContainEqual({
			severity: "flag",
			check: "glossary-missing",
			source: core[0],
			expected: core[1],
		});
	});
});

test("a truncated result is saved flagged with the partial text", async () => {
	const ws = book("zh", { raw: 4, human: 3 });
	const primary = primaryFake("zh", (text) => ({ kind: "truncated", text: text.slice(0, 80) }));
	const { result, saved } = await runFirst(
		ws,
		translateStep(ws, providerOf(primary), 1, translateOptions(ws)),
	);
	expect(result.mark).toBe("flagged");
	expect(saved?.status === "flagged" && saved.findings.map((f) => f.check)).toContain("truncated");
	expect(saved?.status === "flagged" && saved.text.length).toBe(80);
});

describe("refusals", () => {
	test("primary refusal then fallback ok saves done from the fallback with two ledger rows", async () => {
		const ws = book("ko", { raw: 4, human: 3 });
		const primary = primaryFake("ko", () => ({ kind: "refusal", category: "sexual" }));
		const fallback = fallbackFake("ko");
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(result.mark).toBe("done");
		expect(saved?.engine).toBe("openai-api");
		expect(saved?.model).toBe("gpt-6.2-sol");
		expect(saved?.attempts).toBe(2);
		expect(ws.store.spendByPurpose().reduce((n, r) => n + r.calls, 0)).toBe(2);
		expect(fallback.calls[0]?.prefix).toBe(primary.calls[0]?.prefix ?? "missing");
		expect(fallback.calls[0]?.body).toBe(primary.calls[0]?.body ?? "missing");
		expect(result.costUsd).toBeCloseTo(ws.store.totalSpendUsd(), 12);
	});

	test("both engines refusing saves refused with both in refusedBy", async () => {
		const ws = book("ja", { raw: 4, human: 3 });
		const primary = primaryFake("ja", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("ja", () => ({ kind: "refusal" }));
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(result.mark).toBe("refused");
		expect(saved?.status === "refused" && saved.refusedBy).toEqual(["claude-api", "openai-api"]);
		expect(primary.calls).toHaveLength(1);
		expect(fallback.calls).toHaveLength(1);
	});

	test("with fallback null there is exactly one call", async () => {
		const ws = book("zh", { raw: 4, human: 3, config: (c) => ({ ...c, fallback: null }) });
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("zh");
		const { saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(saved?.status).toBe("refused");
		expect(primary.calls).toHaveLength(1);
		expect(fallback.calls).toHaveLength(0);
	});

	test("a plain-text refusal from the primary is treated as a refusal", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh", () => ({ kind: "ok", text: "I can't help with that." }));
		const fallback = fallbackFake("zh");
		const { saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(saved?.status).toBe("done");
		expect(saved?.engine).toBe("openai-api");
		expect(fallback.calls).toHaveLength(1);
	});

	test("a refusal on the primary followed by a flag elsewhere sends no fallback and books the primary", async () => {
		const ws = book("zh", { raw: 6, human: 3 });
		// Chapter 5 is flagged by a concurrent job while chapter 6's primary call is out.
		const primary = createFakeEngine({
			id: "claude-api",
			respond: () => {
				flagForMinors(ws, 5);
				return { kind: "refusal" };
			},
		});
		const fallback = fallbackFake("zh");
		const engines = clearanceGate(providerOf(primary, fallback), ws.store, 0);
		const step = translateStep(ws, engines, 1, {
			...translateOptions(ws),
			range: { from: 6, to: 6 },
		});
		const [six] = step.jobs;
		if (!six) throw new Error("no job for chapter 6");
		await expect(step.worker(six, signal)).rejects.toMatchObject({
			kind: "clearance-changed",
			message: expect.stringContaining("raw chapter 5"),
		});
		expect(primary.calls).toHaveLength(1);
		expect(fallback.calls).toHaveLength(0);
		expect(ws.store.spendByPurpose().map((r) => [r.engine, r.calls])).toEqual([["claude-api", 1]]);
		// The refusal was saved before the fallback asked (U68), so the primary is never paid again.
		const saved = ws.store.latestTranslation(6, "translate");
		expect(saved?.status === "refused" && saved.refusedBy).toEqual(["claude-api"]);
	});
	test("a refusal that names minors is saved blocked with its cost and no fallback", async () => {
		const ws = book("ko", { raw: 4, human: 3 });
		const primary = primaryFake("ko", () => ({
			kind: "refusal",
			category: "Sexual content involving MINORS",
		}));
		const fallback = fallbackFake("ko");
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(result.mark).toBe("blocked");
		expect(saved?.status).toBe("blocked");
		expect(fallback.calls).toHaveLength(0);
		expect(saved?.attempts).toBe(1);
		expect(result.costUsd).toBeGreaterThan(0);
		expect(result.costUsd).toBeCloseTo(ws.store.totalSpendUsd(), 12);
	});

	test("an OpenAI primary does not fall back to the same OpenAI engine", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = fallbackFake("zh", () => ({ kind: "refusal" }));
		const step = translateStep(ws, providerOf(primary), 1, {
			...translateOptions(ws),
			choice: {
				engine: "openai-api",
				model: "gpt-6.2-sol",
				effort: "medium",
				thinking: "adaptive",
			},
		});
		const { saved } = await runFirst(ws, step);
		expect(saved?.status).toBe("refused");
		expect(primary.calls).toHaveLength(1);
	});

	test("a chapter flagged minorsInSexualContent is blocked without any engine call", async () => {
		const ws = book("ko", { raw: 4, human: 3, blocked: { 4: "minors" } });
		const primary = primaryFake("ko");
		const fallback = fallbackFake("ko");
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(result).toEqual({ costUsd: 0, costIsEstimate: false, mark: "blocked" });
		expect(saved?.status).toBe("blocked");
		expect(primary.calls).toHaveLength(0);
		expect(fallback.calls).toHaveLength(0);
		expect(existsSync(join(ws.paths.chaptersDir, "0004.md"))).toBe(false);
	});
});

describe("retryRefused", () => {
	const openaiChoice: ModelChoice = {
		engine: "openai-api",
		model: "gpt-6.2-sol",
		effort: "medium",
		thinking: "adaptive",
	};
	const jobsOf = (ws: Workspace, engines: EngineProvider, choice = ws.config.translate) =>
		translateStep(ws, engines, 2, {
			...translateOptions(ws, { retryRefused: true }),
			choice,
		}).jobs.map((j) => j.rawIndex);

	test("a chapter refused while the fallback was unavailable goes to the fallback only", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		const first = await runFirst(
			ws,
			translateStep(ws, providerOf(primary), 1, translateOptions(ws)),
		);
		expect(first.saved?.status === "refused" && first.saved.refusedBy).toEqual(["claude-api"]);

		const fallback = fallbackFake("zh");
		const engines = providerOf(primary, fallback);
		expect(translateStep(ws, engines, 2, translateOptions(ws)).jobs).toEqual([]);
		// The only engine left that has not refused it is unavailable: nothing to send.
		expect(jobsOf(ws, providerOf(primary))).toEqual([]);
		expect(jobsOf(ws, engines)).toEqual([4]);

		const retry = translateStep(ws, engines, 2, translateOptions(ws, { retryRefused: true }));
		const { result, saved } = await runFirst(ws, retry);
		expect(result.mark).toBe("done");
		expect(saved?.engine).toBe("openai-api");
		expect(primary.calls).toHaveLength(1);
		expect(fallback.calls).toHaveLength(1);
	});

	test("an OpenAI-only refusal is retried on --engine claude-api; a second refusal keeps both", async () => {
		const ws = book("zh", { raw: 4, human: 3, config: (c) => ({ ...c, fallback: null }) });
		const openai = fallbackFake("zh", () => ({ kind: "refusal" }));
		const first = translateStep(ws, providerOf(openai), 1, {
			...translateOptions(ws),
			choice: openaiChoice,
		});
		await runFirst(ws, first);
		const claude = primaryFake("zh", () => ({ kind: "refusal" }));
		const engines = providerOf(claude, openai);
		expect(jobsOf(ws, engines, openaiChoice)).toEqual([]);
		expect(jobsOf(ws, engines)).toEqual([4]);

		const { saved } = await runFirst(
			ws,
			translateStep(ws, engines, 2, translateOptions(ws, { retryRefused: true })),
		);
		expect(saved?.status === "refused" && saved.refusedBy).toEqual(["openai-api", "claude-api"]);
		expect(openai.calls).toHaveLength(1);
		expect(claude.calls).toHaveLength(1);
		expect(jobsOf(ws, engines)).toEqual([]);
		expect(jobsOf(ws, engines, openaiChoice)).toEqual([]);
	});

	test("a chapter both engines refused is not pending", async () => {
		const ws = book("ja", { raw: 4, human: 3 });
		const primary = primaryFake("ja", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("ja", () => ({ kind: "refusal" }));
		const engines = providerOf(primary, fallback);
		await runFirst(ws, translateStep(ws, engines, 1, translateOptions(ws)));
		expect(jobsOf(ws, engines)).toEqual([]);
		expect(jobsOf(ws, engines, openaiChoice)).toEqual([]);
	});

	test("a retry refused for minors is blocked, with no further engine", async () => {
		const ws = book("ko", { raw: 4, human: 3, config: (c) => ({ ...c, fallback: null }) });
		const openai = fallbackFake("ko", () => ({ kind: "refusal" }));
		await runFirst(
			ws,
			translateStep(ws, providerOf(openai), 1, { ...translateOptions(ws), choice: openaiChoice }),
		);
		const claude = primaryFake("ko", () => ({ kind: "refusal", category: "involves a minor" }));
		const engines = clearanceGate(providerOf(claude, openai), ws.store, 0);
		const { result } = await runFirst(
			ws,
			translateStep(ws, engines, 2, translateOptions(ws, { retryRefused: true })),
		);
		expect(result.mark).toBe("blocked");
		expect(openai.calls).toHaveLength(1);
		await rebuild(ws);
		expect(jobsOf(ws, providerOf(claude, openai))).toEqual([]);
	});

	test("U36: a retry after a raise keeps who refused but not what an older refusal said", async () => {
		const ws = book("zh", { raw: 4, human: 3, config: (c) => ({ ...c, fallback: null }) });
		const openai = fallbackFake("zh", () => ({ kind: "refusal" }));
		await runFirst(
			ws,
			translateStep(ws, providerOf(openai), 1, { ...translateOptions(ws), choice: openaiChoice }),
		);
		const earlier = ws.store.latestTranslation(4, "translate");
		expect(earlier?.status === "refused" && earlier.detail).toContain("openai-api");
		// Training chapter 2 is flagged: the raise makes the refused row stale.
		ws.store.blockForMinors([{ from: 2, to: 2 }], "refused-prompt", "test-model");
		await rebuild(ws);

		const claude = primaryFake("zh", () => ({ kind: "refusal" }));
		const { saved } = await runFirst(
			ws,
			translateStep(
				ws,
				providerOf(claude, openai),
				2,
				translateOptions(ws, { retryRefused: true }),
			),
		);
		if (saved?.status !== "refused") throw new Error("not refused");
		expect(saved.refusedBy).toEqual(["openai-api", "claude-api"]);
		expect(saved.detail).not.toContain("openai-api");
		expect(saved.detail).toContain("claude-api");
	});

	test("a retry at the same generation keeps what the earlier refusal said", async () => {
		const ws = book("zh", { raw: 4, human: 3, config: (c) => ({ ...c, fallback: null }) });
		const openai = fallbackFake("zh", () => ({ kind: "refusal" }));
		await runFirst(
			ws,
			translateStep(ws, providerOf(openai), 1, { ...translateOptions(ws), choice: openaiChoice }),
		);
		const claude = primaryFake("zh", () => ({ kind: "refusal" }));
		const { saved } = await runFirst(
			ws,
			translateStep(
				ws,
				providerOf(claude, openai),
				2,
				translateOptions(ws, { retryRefused: true }),
			),
		);
		expect(saved?.status === "refused" && saved.detail).toMatch(/^openai-api .*; claude-api /);
	});

	test("a blocked chapter is never pending", async () => {
		const ws = book("zh", { raw: 6, human: 3, blocked: { 4: "minors", 5: "refused" } });
		const primary = primaryFake("zh");
		const engines = providerOf(primary, fallbackFake("zh"));
		const step = translateStep(ws, engines, 1, translateOptions(ws));
		for (const job of step.jobs) await step.worker(job, signal);
		expect(ws.store.latestTranslation(4, "translate")?.status).toBe("blocked");
		expect(ws.store.latestTranslation(5, "translate")?.status).toBe("blocked");
		expect(jobsOf(ws, engines)).toEqual([]);
		expect(jobsOf(ws, engines, openaiChoice)).toEqual([]);
	});
});

test("a chapter whose content check was refused is blocked with its reason and no call", async () => {
	const ws = book("zh", { raw: 5, human: 3, blocked: { 4: "refused" } });
	const primary = primaryFake("zh");
	const fallback = fallbackFake("zh");
	const step = translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(ws.store.latestTranslation(4, "translate")).toMatchObject({
		status: "blocked",
		reason: "content-check-refused",
		attempts: 0,
	});
	expect(primary.calls.map((c) => chapterInBody(c.body).title)).toEqual([
		rawChapter("zh", 5).title,
	]);
	expect(fallback.calls).toHaveLength(0);
	// Its tail stays out of chapter 5's context too.
	expect(primary.calls[0]?.body).not.toContain("End of the previous chapter");
});

test("a minors refusal mid-run pauses the run, and after the rebuild nothing of the chapter is sent", async () => {
	const ws = book("zh", { raw: 7, human: 3 });
	// Chapter 5's notes name 玄冰剑, merged by a prepass while it was clean.
	const frost: Term = {
		source: "玄冰剑",
		rendering: "Frost Sword",
		type: "item",
		gender: "unknown",
		aliases: [],
	};
	setTerms(ws, 5, [frost]);
	await prepassStep(ws, providerOf(createFakeEngine()), 1, null).finish?.(signal);
	expect(ws.loadLearned()?.glossary.entries.map((e) => e.source)).toContain(frost.source);
	const before = ws.store.clearance();
	const translate = translating("zh");
	const primary = createFakeEngine({
		id: "claude-api",
		respond: (request) =>
			chapterInBody(request.body).title === rawChapter("zh", 5).title
				? { kind: "refusal", category: "involves a minor" }
				: translate(request),
	});
	const step = translateStep(
		ws,
		clearanceGate(providerOf(primary), ws.store, 0),
		1,
		translateOptions(ws),
	);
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
	// Chapter 4 answered first and keeps the old stamp; chapter 6 was never sent.
	expect(primary.calls.map((c) => chapterInBody(c.body).title)).toEqual(
		[4, 5].map((n) => rawChapter("zh", n).title),
	);
	expect(ws.store.latestTranslation(4, "translate")).toMatchObject({
		status: "done",
		generation: before,
	});
	expect(ws.store.latestTranslation(5, "translate")?.status).toBe("blocked");
	expect(ws.store.getNotes(5)?.contentFlags.minorsInSexualContent).toBe(true);
	expect(ws.store.latestTranslation(6, "translate")).toBeNull();
	expect(() => translateStep(ws, providerOf(primary), 2, translateOptions(ws))).toThrow(
		/out of date: raw chapter 5 was flagged/,
	);

	const rebuilt = await rebuild(ws);
	const sent = primary.calls.length;
	const rerun = translateStep(ws, providerOf(primary), 2, translateOptions(ws));
	// Chapter 4's row is stale and not restamped: the core glossary in its prefix held 玄冰剑,
	// which only chapter 5 supplied (ADR 0002), so it is bought again.
	expect(rerun.restamped).toEqual([]);
	expect(rerun.jobs.map((j) => j.rawIndex)).toEqual([4, 6, 7]);
	for (const job of rerun.jobs) await rerun.worker(job, signal);
	const five = rawChapter("zh", 5).text.split("\n\n")[0] ?? "-";
	for (const call of [...rebuilt, ...primary.calls.slice(sent)]) {
		for (const text of [five, "Summary of chapter 5.", frost.source, frost.rendering]) {
			expect(`${call.prefix}\n${call.body}`).not.toContain(text);
		}
	}
	const six = primary.calls
		.slice(sent)
		.find((c) => chapterInBody(c.body).title === rawChapter("zh", 6).title);
	expect(six?.body).not.toContain("End of the previous chapter");
});
// Saves chapter `n`'s notes again with the minors flag set, as a minors refusal would.
function flagForMinors(ws: Workspace, n: number) {
	const notes = ws.store.getNotes(n);
	if (!notes) throw new Error(`no notes for chapter ${n}`);
	ws.store.saveNotes({
		...notes,
		contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
	});
}

test("isSendable never passes a range that names no chapter", () => {
	const ws = book("zh", { raw: 6, human: 3 });
	expect(isSendable(ws.store, { from: 1, to: 6 })).toBe(true);
	for (const range of [
		{ from: 5, to: 4 },
		{ from: 0, to: 0 },
		{ from: 1.5, to: 2 },
	]) {
		expect(isSendable(ws.store, range)).toBe(false);
	}
});
describe("provider retries", () => {
	const rateLimited = (): FakeReply => ({
		kind: "error",
		error: new EngineError("rate-limited", "slow down", {
			engine: "claude-api",
			retryAfterMs: 0,
		}),
	});
	// The production wrapping: the clearance gate's retry loop over a fake.
	const retried = (ws: Workspace, engine: ReturnType<typeof createFakeEngine>): EngineProvider =>
		clearanceGate(providerOf(engine), ws.store, 0);

	test("A18: a chapter flagged during the backoff of a rate limit gets no retry", async () => {
		const ws = book("zh", { raw: 6, human: 3 });
		// Chapter 6's first attempt is rate limited; chapter 5 is flagged before the retry.
		const primary = createFakeEngine({
			id: "claude-api",
			respond: () => {
				flagForMinors(ws, 5);
				return rateLimited();
			},
		});
		const step = translateStep(ws, retried(ws, primary), 1, {
			...translateOptions(ws),
			range: { from: 6, to: 6 },
		});
		const [six] = step.jobs;
		if (!six) throw new Error("no job for chapter 6");
		await expect(step.worker(six, signal)).rejects.toMatchObject({ kind: "clearance-changed" });
		expect(primary.calls).toHaveLength(1);
		expect(ws.store.latestTranslation(6, "translate")).toBeNull();
	});
});

describe("job lists", () => {
	test("a rerun lists only unfinished chapters; retryFlagged adds flagged ones with their findings", async () => {
		const ws = book("zh", { raw: 6, human: 3 });
		const flagging = primaryFake("zh", (text) => ({ kind: "ok", text: `${text} 王明` }));
		await runFirst(ws, translateStep(ws, providerOf(flagging), 1, translateOptions(ws)));
		const rerun = translateStep(ws, providerOf(flagging), 2, translateOptions(ws));
		expect(rerun.jobs.map((j) => j.rawIndex)).toEqual([5, 6]);

		const clean = primaryFake("zh");
		const retry = translateStep(
			ws,
			providerOf(clean),
			3,
			translateOptions(ws, { retryFlagged: true }),
		);
		expect(retry.jobs.map((j) => j.rawIndex)).toEqual([4, 5, 6]);
		const { saved } = await runFirst(ws, retry);
		expect(clean.calls[0]?.body).toContain("The last attempt had these problems");
		expect(clean.calls[0]?.body).toContain("untranslated text left in the output: 王明");
		expect(saved?.status).toBe("done");
	});

	test("U50: a chapter saved blocked without a call is a local job that costs nothing", () => {
		const ws = book("zh", { raw: 6, human: 3, blocked: { 4: "minors" } });
		const step = translateStep(ws, providerOf(primaryFake("zh")), 1, translateOptions(ws));
		const [blocked, sent] = step.jobs;
		expect(blocked).toMatchObject({ rawIndex: 4, local: true, estimateUsd: 0 });
		expect(sent).toMatchObject({ rawIndex: 5, local: false });
		expect(sent?.estimateUsd).toBeGreaterThan(0);
	});

	test("chapters without prepass notes are not jobs and are listed in needsPrepass", () => {
		const ws = book("zh", { raw: 6, human: 3, holdoutFrom: 2, withoutNotes: [2, 5] });
		const engines = providerOf(primaryFake("zh"));
		const step = translateStep(ws, engines, 1, translateOptions(ws));
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([4, 6]);
		expect(step.needsPrepass).toEqual([5]);
		const evalStep = translateStep(ws, engines, 1, { ...translateOptions(ws), purpose: "eval" });
		expect(evalStep.jobs.map((j) => j.rawIndex)).toEqual([3]);
		expect(evalStep.needsPrepass).toEqual([2]);
	});

	test("a blocked or unchecked previous chapter sends neither its tail nor its summary", async () => {
		const ws = book("zh", { raw: 6, human: 3, withoutNotes: [5], blocked: { 3: "minors" } });
		const primary = primaryFake("zh");
		const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([4, 6]);
		for (const job of step.jobs) await step.worker(job, signal);
		const [four, six] = primary.calls.map((c) => c.body);
		expect(four).not.toContain("Summary of chapter 3.");
		expect(four).not.toContain("End of the previous chapter");
		expect(four).toContain("Summary of chapter 2.");
		expect(six).not.toContain("End of the previous chapter");
		expect(six).toContain("Summary of chapter 4.");
	});

	test("a provider's minors refusal blocks the chapter for every later choice and as context", async () => {
		const ws = book("ja", { raw: 5, human: 5, holdoutFrom: 4 });
		const translate = translating("ja");
		const primary = createFakeEngine({
			id: "claude-api",
			respond: (request) =>
				chapterInBody(request.body).title.replace(/\D/g, "") === "4"
					? { kind: "refusal", category: "involves a minor" }
					: translate(request),
		});
		const evalOptions = { ...translateOptions(ws), purpose: "eval" as const };
		const first = translateStep(ws, providerOf(primary), 1, evalOptions);
		for (const job of first.jobs) await first.worker(job, signal);
		expect(ws.store.latestTranslation(4, "eval")?.status).toBe("blocked");
		const five = primary.calls.find((c) => chapterInBody(c.body).title.includes("5"));
		expect(five?.body).not.toContain("End of the previous chapter");
		expect(five?.body).not.toContain("Summary of chapter 4.");

		expect(() => translateStep(ws, providerOf(primary), 2, evalOptions)).toThrow(/out of date/);

		await rebuild(ws);
		const high = { ...ws.config.translate, effort: "high" as const };
		const again = translateStep(ws, providerOf(primary), 2, { ...evalOptions, choice: high });
		const calls = primary.calls.length;
		for (const job of again.jobs) await again.worker(job, signal);
		expect(primary.calls.filter((c) => chapterInBody(c.body).title.includes("4"))).toHaveLength(1);
		expect(primary.calls.length).toBe(calls + 1);
		expect(ws.store.latestTranslation(4, "eval")).toMatchObject({
			status: "blocked",
			attempts: 0,
		});
	});

	test("a chapter whose notes are stale is listed in needsPrepass and gets no job", () => {
		const ws = book("zh", { raw: 6, human: 3 });
		flagForMinors(ws, 2);
		// Learn has rebuilt, and a prepass has restamped chapters 4 and 6 so far.
		restamp(ws, [4, 6]);
		const step = translateStep(ws, providerOf(primaryFake("zh")), 1, translateOptions(ws));
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([4, 6]);
		expect(step.needsPrepass).toEqual([5]);
	});

	test("A23: one chapter reads notes a few times and the clearance once per attempt", async () => {
		const ws = book("zh", { raw: 600, human: 150 });
		const reads = { notes: 0, clearance: 0 };
		const store = new Proxy(ws.store, {
			get(target, key, receiver) {
				if (key === "getNotes" || key === "listNotes") reads.notes++;
				if (key === "clearance") reads.clearance++;
				return Reflect.get(target, key, receiver);
			},
		});
		const transient = new EngineError("transient", "reset", { engine: "claude-api" });
		const translate = translating("zh");
		const primary = createFakeEngine({
			id: "claude-api",
			respond: (request, call) =>
				call === 0 ? { kind: "error", error: transient } : translate(request),
		});
		const engines = clearanceGate(providerOf(primary), store, 0);
		const step = translateStep({ ...ws, store }, engines, 1, { ...translateOptions(ws), limit: 1 });
		expect(step.jobs).toHaveLength(1);
		const { saved } = await runFirst(ws, step);
		expect(saved?.status).toBe("done");
		expect(primary.calls).toHaveLength(2);
		expect(reads.notes).toBeLessThanOrEqual(ws.config.context.summaries + 10);
		expect(reads.clearance).toBe(1 + primary.calls.length);
	});

	test("translate and eval refuse to run while imported human chapters are unaligned", () => {
		const ws = book("zh", { raw: 6, human: 3 });
		ws.store.saveAlignment([]);
		const engines = providerOf(primaryFake("zh"));
		expect(() => translateStep(ws, engines, 1, translateOptions(ws))).toThrow("tsuzuki align");
		expect(() =>
			translateStep(ws, engines, 1, { ...translateOptions(ws), purpose: "eval" }),
		).toThrow("tsuzuki align");
	});

	test("a failed chapter file write still completes the saved chapter", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		rmSync(ws.paths.chaptersDir, { recursive: true, force: true });
		writeFileSync(ws.paths.chaptersDir, "not a directory");
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primaryFake("zh")), 1, translateOptions(ws)),
		);
		expect(result.mark).toBe("done");
		expect(saved?.status).toBe("done");
	});

	test("eval pending rows follow the requested choice, not the answering engine", async () => {
		const ws = book("ja", { raw: 5, human: 4, holdoutFrom: 4 });
		const primary = primaryFake("ja", () => ({ kind: "refusal" }));
		const engines = providerOf(primary, fallbackFake("ja"));
		const evalOptions = { ...translateOptions(ws), purpose: "eval" as const };
		const first = translateStep(ws, engines, 1, evalOptions);
		for (const job of first.jobs) await first.worker(job, signal);
		expect(ws.store.latestTranslation(4, "eval")?.engine).toBe("openai-api");
		expect(translateStep(ws, engines, 2, evalOptions).jobs).toEqual([]);
		const high = { ...ws.config.translate, effort: "high" as const };
		const higher = translateStep(ws, engines, 2, { ...evalOptions, choice: high });
		expect(higher.jobs.map((j) => j.rawIndex)).toEqual([4]);
		const generation = ws.store.clearance();
		expect((await writeEvalReport(ws, 2, { choice: high, judge: null, generation })).rows).toEqual(
			[],
		);
	});

	test("limit and range narrow the job list", () => {
		const ws = book("ko", { raw: 8, human: 2 });
		const engines = providerOf(primaryFake("ko"));
		const limited = translateStep(ws, engines, 1, { ...translateOptions(ws), limit: 2 });
		expect(limited.jobs.map((j) => j.rawIndex)).toEqual([3, 4]);
		const ranged = translateStep(ws, engines, 1, {
			...translateOptions(ws),
			range: { from: 6, to: 20 },
		});
		expect(ranged.jobs.map((j) => j.rawIndex)).toEqual([6, 7, 8]);
	});

	test("eval lists exactly the holdout raw chapters and writes nothing under out/chapters", async () => {
		const ws = book("ja", { raw: 6, human: 4, holdoutFrom: 3 });
		const primary = primaryFake("ja");
		const step = translateStep(ws, providerOf(primary), 1, {
			...translateOptions(ws),
			purpose: "eval",
		});
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([3, 4]);
		for (const job of step.jobs) await step.worker(job, signal);
		expect(ws.store.latestTranslation(3, "eval")?.status).toBe("done");
		expect(ws.store.latestTranslation(3, "translate")).toBeNull();
		expect(existsSync(ws.paths.chaptersDir) ? readdirSync(ws.paths.chaptersDir) : []).toEqual([]);
		const again = translateStep(ws, providerOf(primary), 2, {
			...translateOptions(ws),
			purpose: "eval",
		});
		expect(again.jobs).toEqual([]);
	});
});

describe("eval report", () => {
	async function evaluated(lang: SourceLang) {
		const ws = book(lang, { raw: 7, human: 5, holdoutFrom: 4 });
		const step = translateStep(ws, providerOf(primaryFake(lang)), 1, {
			...translateOptions(ws),
			purpose: "eval",
		});
		for (const job of step.jobs) await step.worker(job, signal);
		return ws;
	}

	test("writes the report and side-by-side files with chrF, glossary adherence and projected cost", async () => {
		const ws = await evaluated("zh");
		const { reportPath, rows } = await writeEvalReport(ws, 1, {
			choice: ws.config.translate,
			judge: null,
			generation: ws.store.clearance(),
		});
		expect(rows.map((r) => r.rawIndex)).toEqual([4, 5]);
		for (const row of rows) {
			expect(row.chrF).toBeGreaterThan(0.5);
			expect(row.glossary).toEqual({ locked: 2, rendered: 2, share: 1 });
			expect(row.lengthRatio).toBeGreaterThan(0);
			expect(row.costPer1kChars).toBeGreaterThan(0);
			expect(row.judge).toBeNull();
		}
		const report = readFileSync(reportPath, "utf8");
		expect(reportPath).toBe(join(ws.paths.evalDir, "report-1.md"));
		expect(report).toContain("Projected cost of the rest");
		expect(report).toMatch(/Left to translate \| 2 chapters/);
		expect(report).toContain("Cache hit share");
		const side = readFileSync(join(ws.paths.evalDir, "1", "0004.md"), "utf8");
		expect(side).toContain("## Human");
		expect(side).toContain("## Machine");
		expect(ws.store.spendByPurpose().some((r) => r.purpose === "eval-judge")).toBe(false);
	});

	test("no side-by-side file for a group with a blocked raw chapter, also when rewritten", async () => {
		const ws = await evaluated("zh");
		const sideDir = join(ws.paths.evalDir, "1");
		const write = () =>
			writeEvalReport(ws, 1, {
				choice: ws.config.translate,
				judge: null,
				generation: ws.store.clearance(),
			});
		await write();
		expect(readdirSync(sideDir).sort()).toEqual(["0004.md", "0005.md"]);

		// The flag raises the generation: no eval row is released, so no side file is written (U22).
		// The bundle and notes are stamped current again, as the eval step requires.
		flagForMinors(ws, 5);
		restamp(ws);
		await write();
		expect(existsSync(sideDir) ? readdirSync(sideDir) : []).toEqual([]);
	});

	test("a fake judge's scores appear and its calls are recorded as eval-judge", async () => {
		const ws = await evaluated("ko");
		const judge = createFakeEngine({
			id: "openai-api",
			respond: (request) => ({
				kind: "ok",
				text: request.json
					? JSON.stringify({
							accuracy: 4,
							fluency: 5,
							styleMatch: 3,
							mistranslations: [{ source: "철수", machine: "Chul", problem: "name shortened" }],
						})
					: "not json",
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
		expect(judge.calls).toHaveLength(2);
		expect(judge.calls.every((c) => c.purpose === "eval-judge" && c.json !== null)).toBe(true);
		expect(rows[0]?.judge).toEqual({
			kind: "scored",
			accuracy: 4,
			fluency: 5,
			styleMatch: 3,
			mistranslations: [{ source: "철수", machine: "Chul", problem: "name shortened" }],
		});
		const judged = ws.store.spendByPurpose().filter((r) => r.purpose === "eval-judge");
		expect(judged.reduce((n, r) => n + r.calls, 0)).toBe(2);
		const report = readFileSync(reportPath, "utf8");
		expect(report).toContain("4 / 5 / 3");
		expect(report).toContain("name shortened");
	});

	test("a saved judge verdict is reused only for the same judge effort and thinking", async () => {
		const ws = await evaluated("ko");
		const verdict = { accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] };
		const judge = createFakeEngine({
			id: "openai-api",
			respond: () => ({ kind: "ok", text: JSON.stringify(verdict) }),
		});
		const judgeChoice = ws.config.fallback ?? ws.config.translate;
		const report = (choice: ModelChoice) =>
			writeEvalReport(ws, 2, {
				choice: ws.config.translate,
				judge: { engines: providerOf(judge), choice, signal },
				generation: ws.store.clearance(),
			});
		await report(judgeChoice);
		await report(judgeChoice);
		expect(judge.calls).toHaveLength(2);
		await report({ ...judgeChoice, effort: judgeChoice.effort === "high" ? "low" : "high" });
		expect(judge.calls).toHaveLength(4);
		await report({ ...judgeChoice, thinking: judgeChoice.thinking === "off" ? "adaptive" : "off" });
		expect(judge.calls).toHaveLength(6);
	});
});

test("two raw chapters aligned to one human chapter are scored and judged once as a group", async () => {
	const group = (raw: [number, number], human: number): AlignmentGroup => ({
		raw: { from: raw[0], to: raw[1] },
		human: { from: human, to: human },
		confidence: 1,
		method: "auto",
	});
	const alignment = [group([1, 1], 1), group([2, 2], 2), group([3, 3], 3), group([4, 5], 4)];
	const ws = book("zh", { raw: 5, human: 4, holdoutFrom: 4, alignment });
	// The human chapter covers both raw chapters.
	const both = [4, 5].map((i) => cleanTranslation("zh", rawChapter("zh", i).text, "x"));
	ws.store.replaceChapters("human", [
		...[1, 2, 3].flatMap((i) => {
			const c = ws.store.getChapter("human", i);
			return c ? [c] : [];
		}),
		{
			side: "human",
			index: 4,
			title: "Chapter 4",
			text: both.map((t) => t.replace(/^# x\n\n/, "")).join("\n\n"),
			sourceRef: "human/4.txt",
			sha256: "human-4-merged",
		},
	]);
	// Changing a human chapter clears the alignment and moves the clearance generation; align,
	// learn and prepass would redo what they built.
	ws.store.saveAlignment(alignment);
	restamp(ws);
	const step = translateStep(ws, providerOf(primaryFake("zh")), 1, {
		...translateOptions(ws),
		purpose: "eval",
	});
	for (const job of step.jobs) await step.worker(job, signal);
	const judge = createFakeEngine({
		id: "openai-api",
		respond: () => ({
			kind: "ok",
			text: JSON.stringify({ accuracy: 5, fluency: 5, styleMatch: 5, mistranslations: [] }),
		}),
	});
	const generation = ws.store.clearance();
	const { rows } = await writeEvalReport(ws, 2, {
		choice: ws.config.translate,
		judge: {
			engines: providerOf(judge),
			choice: ws.config.fallback ?? ws.config.translate,
			signal,
		},
		generation,
	});
	expect(rows.map((r) => r.rawIndex)).toEqual([4, 5]);
	expect(judge.calls).toHaveLength(1);
	expect(rows[0]?.chrF).toBeCloseTo(1, 5);
	expect(rows[1]?.chrF).toBe(rows[0]?.chrF ?? -1);
	expect(rows[0]?.lengthRatio).toBeCloseTo(1, 1);
	expect(rows[0]?.costUsd).not.toBe(0);

	// A resumed report reuses the saved verdict instead of paying the judge again.
	const again = await writeEvalReport(ws, 3, {
		choice: ws.config.translate,
		judge: {
			engines: providerOf(judge),
			choice: ws.config.fallback ?? ws.config.translate,
			signal,
		},
		generation,
	});
	expect(judge.calls).toHaveLength(1);
	expect(again.rows[0]?.judge).toEqual(rows[0]?.judge ?? null);
});

test("the run controller drives translateStep over a 6-chapter book, and a second run has no jobs", async () => {
	const ws = book("ja", { raw: 6, human: 0 });
	const primary = createFakeEngine({ id: "claude-api", delayMs: 1, respond: translating("ja") });
	const engines = providerOf(primary);
	const runId = ws.store.startRun("translate");
	const step = translateStep(ws, engines, runId, translateOptions(ws));
	expect(step.jobs).toHaveLength(6);
	const controller = createRunController({
		...step,
		concurrency: 3,
		budgetUsd: null,
		spentBeforeUsd: ws.store.totalSpendUsd(),
		maxAttempts: 2,
	});
	const final = await controller.start();
	expect(final.state.kind).toBe("finished");
	expect(final.done).toBe(6);
	expect(ws.store.listTranslations("translate").map((t) => t.status)).toEqual(
		Array(6).fill("done"),
	);
	expect(readdirSync(ws.paths.chaptersDir).sort()).toEqual([
		"0001.md",
		"0002.md",
		"0003.md",
		"0004.md",
		"0005.md",
		"0006.md",
	]);
	expect(final.runSpentUsd).toBeCloseTo(ws.store.totalSpendUsd(), 12);
	expect(ws.store.spendByPurpose()[0]?.calls).toBe(6);
	// Cache priming: the first chapter ran alone and wrote the prefix; every later one read it.
	const usage = [1, 2, 3, 4, 5, 6].map((i) => ws.store.latestTranslation(i, "translate")?.usage);
	expect(usage[0]?.cacheWriteShort).toBeGreaterThan(0);
	expect(usage.slice(1).every((u) => u?.cacheWriteShort === 0 && (u?.cacheRead ?? 0) > 0)).toBe(
		true,
	);

	const second = translateStep(ws, engines, ws.store.startRun("translate"), translateOptions(ws));
	expect(second.jobs).toHaveLength(0);
});

describe("data derived from a chapter flagged after it was built", () => {
	// Neither source form occurs in the raw text, so a request names one only through learn.
	const masterQing: Term = {
		source: "秘师",
		rendering: "Master Qing",
		type: "character",
		gender: "male",
		aliases: [],
	};
	const wangMing: Term = { ...masterQing, source: "王明", rendering: "Wang Ming" };
	// Raw 1-3 are aligned 1:1 with human 1-3, the whole training range (no holdout).
	const trainingBook = () => book("zh", { raw: 8, human: 3 });
	// Translates chapter `n` and returns its call.
	const translated = async (ws: Workspace, n: number) => {
		const primary = primaryFake("zh");
		const step = translateStep(ws, providerOf(primary), 2, {
			...translateOptions(ws),
			range: { from: n, to: n },
		});
		for (const job of step.jobs) await step.worker(job, signal);
		const call = primary.calls.at(-1);
		if (!call) throw new Error(`chapter ${n} was not sent`);
		return call;
	};

	test("a training chapter flagged after learn stops translate until learn has rebuilt without it", async () => {
		const ws = trainingBook();
		// Group 2 alone names 秘师; groups 1 and 3 name 王明, whose voice lines are sampled
		// from every group, 2 included.
		const termsFor = (group: number) => (group === 2 ? [masterQing] : [wangMing]);
		const learner = await relearn(ws, termsFor);
		const voicesCall = learner.calls.find((c) => c.json === VOICES_SCHEMA);
		expect(voicesCall?.body).toContain("## 秘师 → Master Qing");
		const before = await translated(ws, 6);
		expect(before.prefix).toContain("STYLE FROM TRAINING.");
		expect(before.prefix).toContain("Master Qing");

		// A raw reimport and its re-check, or a refusal, flags training chapter 2.
		flagForMinors(ws, 2);
		expect(() => translateStep(ws, providerOf(primaryFake("zh")), 2, translateOptions(ws))).toThrow(
			/out of date: raw chapter 2 was flagged/,
		);
		const two = rawChapter("zh", 2).text.split("\n\n")[0] ?? "-";
		for (const call of await rebuild(ws, termsFor)) {
			expect(`${call.prefix}\n${call.body}`).not.toContain(two);
		}
		const after = await translated(ws, 7);
		const sent = `${after.prefix}\n${after.body}`;
		expect(sent).not.toContain("Master Qing");
		expect(sent).not.toContain("秘师");
		expect(after.prefix).toContain("王明 → Wang Ming");
	});
	test("a learn rerun after the split changes builds no entry from a training group flagged since", async () => {
		const ws = trainingBook();
		await relearn(ws, (group) => (group === 2 ? [masterQing, wangMing] : [wangMing]));
		ws.store.setHoldout(3);
		flagForMinors(ws, 2);
		const learner = await relearn(ws, () => {
			throw new Error("cached terms are reused");
		});
		for (const call of learner.calls) expect(`${call.prefix}\n${call.body}`).not.toContain("秘师");
		const sources = ws.loadLearned()?.glossary.entries.map((e) => e.source);
		expect(sources).toContain("王明");
		expect(sources).not.toContain("秘师");
	});

	test("a prepass entry promoted to human by learn leaves every prompt once its chapter is flagged", async () => {
		const ws = trainingBook();
		// Chapter 5 alone names 独有名字, with aliases 竹林 and 秘密别名.
		const unique: Term = { ...masterQing, source: "独有名字", rendering: "Unique Name" };
		const notes = ws.store.getNotes(5);
		if (!notes) throw new Error("no notes for chapter 5");
		ws.store.saveNotes({ ...notes, terms: [{ ...unique, aliases: ["竹林", "秘密别名"] }] });
		await prepassStep(ws, providerOf(createFakeEngine()), 1, null).finish?.(signal);
		// Every training chapter reports 竹林, which routes into 独有名字 while chapter 5 is clean.
		await relearn(ws, () => [{ ...unique, source: "竹林", rendering: "CleanName" }]);
		const promoted = ws.loadLearned()?.glossary.entries.find((e) => e.source === unique.source);
		expect(promoted).toMatchObject({ origin: "human", rendering: "CleanName" });
		expect((await translated(ws, 7)).prefix).toContain("独有名字 → CleanName");

		flagForMinors(ws, 5);
		await rebuild(ws, () => [{ ...unique, source: "竹林", rendering: "CleanName" }]);
		const after = await translated(ws, 8);
		expect(after.prefix).toContain("竹林 → CleanName");
		for (const text of ["独有名字", "秘密别名"]) {
			expect(`${after.prefix}\n${after.body}`).not.toContain(text);
		}
	});

	test("A16: a retry note from before a flag is not sent, however many retries carried it", async () => {
		// Chapter 4 ends with a line no other chapter has.
		const tail = "秘密尾声";
		const ws = book("zh", {
			raw: 6,
			human: 3,
			rawText: (i, text) => (i === 4 ? `${text}\n\n${tail}` : text),
		});
		// Every attempt copies that line, untranslated, when its prompt carries it.
		const translate = translating("zh");
		const echoing = createFakeEngine({
			id: "claude-api",
			respond: (request) => {
				const reply = translate(request);
				const echo = request.body.includes(tail) ? ` ${tail}` : "";
				return reply.kind === "ok" ? { kind: "ok", text: `${reply.text}${echo}` } : reply;
			},
		});
		const five = async (retryFlagged: boolean) => {
			const step = translateStep(ws, clearanceGate(providerOf(echoing), ws.store, 0), 1, {
				...translateOptions(ws, { retryFlagged }),
				range: { from: 5, to: 5 },
			});
			for (const job of step.jobs) await step.worker(job, signal);
			const row = ws.store.latestTranslation(5, "translate");
			return row?.status === "flagged" ? row.findings : [];
		};
		const quoted = expect.objectContaining({ check: "leftover-cjk", samples: [tail] });
		expect(await five(false)).toContainEqual(quoted);
		expect(await five(true)).toContainEqual(quoted);
		expect(echoing.calls[1]?.body).toContain(`untranslated text left in the output: ${tail}`);

		const sent = echoing.calls.length;
		flagForMinors(ws, 4);
		const rebuilt = await rebuild(ws);
		expect(await five(true)).toEqual([]);
		const after = echoing.calls.slice(sent);
		expect(after).toHaveLength(1);
		expect(after[0]?.body).not.toContain("The last attempt had these problems");
		for (const call of [...rebuilt, ...after]) {
			expect(`${call.prefix}\n${call.body}`).not.toContain(tail);
		}
	});
});

describe("the content check's prefix", () => {
	const secret = {
		source: "秘传",
		rendering: "Secret Art",
		type: "skill" as const,
		gender: "unknown" as const,
		aliases: [],
		status: "locked" as const,
		origin: "human" as const,
		acceptedRenderings: [],
		reading: null,
		allowShort: false,
		chapterCount: 1,
		firstSeen: 2,
		note: null,
	};
	test("carries no prepass entry", async () => {
		const ws = book("zh", { raw: 7, human: 3, withoutNotes: [7] });
		const notes = ws.store.getNotes(5);
		if (!notes) throw new Error("no notes for chapter 5");
		const frost: Term = { ...secret, source: "玄冰剑", rendering: "Frost Sword" };
		ws.store.saveNotes({ ...notes, terms: [frost] });
		await prepassStep(ws, providerOf(createFakeEngine()), 1, null).finish?.(signal);
		expect(ws.loadLearned()?.glossary.entries.map((e) => e.source)).toContain(frost.source);
		const cheap = createFakeEngine({ respond: noting() });
		const step = prepassStep(ws, providerOf(cheap), 1, { from: 7, to: 7 });
		for (const job of step.jobs) await step.worker(job, signal);
		expect(cheap.calls[0]?.prefix).toContain(`${TERMS.zh[0][0]} → ${TERMS.zh[0][1]}`);
		expect(cheap.calls[0]?.prefix).not.toContain("Frost Sword");
	});
});

describe("restamp after a raise (U20)", () => {
	const range = (from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, i) => from + i);

	// A provider's refusal naming minors on a request that carries raw chapter `n`. The gate
	// records it, which flags the chapter and raises the generation.
	async function refusedForMinors(ws: Workspace, n: number) {
		const refusing = createFakeEngine({
			id: "claude-api",
			respond: () => ({ kind: "refusal", category: "involves a minor" }),
		});
		const gated = clearanceGate(providerOf(refusing), ws.store, 0)("claude-api");
		if (gated.kind !== "ready") throw new Error("no engine");
		await gated.engine.complete(
			requestFor(ws.config.translate, {
				purpose: "eval-judge",
				prefix: "",
				body: `Chapter ${n}`,
				json: null,
				maxOutputTokens: 100,
				cacheTtl: "short",
				generation: ws.store.clearance(),
				subjects: [{ from: n, to: n }],
			}),
			signal,
		);
		expect(ws.store.getNotes(n)?.contentFlags.minorsInSexualContent).toBe(true);
	}

	// Chapters 4 to 13 translated under a bundle learn built itself, so a rebuild that learns the
	// same things gives the same prefix. Then chapter 4 is refused for minors.
	async function flaggedBook() {
		const ws = book("zh", {
			raw: 13,
			human: 3,
			config: (c) => ({ ...c, context: { ...c.context, summaries: 3 } }),
		});
		const learned = ws.loadLearned();
		if (!learned) throw new Error("nothing learned");
		ws.saveLearned({ glossary: { ...learned.glossary, entries: [] } }, ws.store.clearance());
		await rebuild(ws);
		const primary = primaryFake("zh");
		const first = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
		expect(first.jobs.map((j) => j.rawIndex)).toEqual(range(4, 13));
		for (const job of first.jobs) await first.worker(job, signal);
		await refusedForMinors(ws, 4);
		return { ws, primary };
	}

	const titles = (calls: EngineRequest[]) => calls.map((c) => chapterInBody(c.body).title);

	test("after a flag only the chapters that carried its tail or summary are bought again", async () => {
		const { ws, primary } = await flaggedBook();
		await rebuild(ws);

		const plan = translateStep(ws, providerOf(primary), 2, {
			...translateOptions(ws),
			planOnly: true,
		});
		expect(plan.retranslated).toEqual([5, 6, 7]);
		expect(plan.restamped).toEqual(range(8, 13));
		// Chapter 4 is a job only to be saved blocked, without a call.
		expect(plan.jobs.map((j) => j.rawIndex)).toEqual([4, 5, 6, 7]);
		// A plan writes nothing.
		expect(ws.store.releasedTranslation(8, "translate")).toBeNull();

		const sent = primary.calls.length;
		const run = translateStep(ws, providerOf(primary), 2, translateOptions(ws));
		expect(run.restamped).toEqual(range(8, 13));
		expect(run.jobs.map((j) => j.rawIndex)).toEqual([4, 5, 6, 7]);
		for (const n of range(8, 13))
			expect(ws.store.releasedTranslation(n, "translate")).not.toBeNull();
		for (const job of run.jobs) await run.worker(job, signal);
		expect(titles(primary.calls.slice(sent))).toEqual(
			[5, 6, 7].map((n) => rawChapter("zh", n).title),
		);
		expect(ws.store.latestTranslation(4, "translate")?.status).toBe("blocked");
		for (const n of range(5, 13))
			expect(ws.store.releasedTranslation(n, "translate")).not.toBeNull();
		expect(translateStep(ws, providerOf(primary), 3, translateOptions(ws)).jobs).toEqual([]);
	});

	test("after a flag and a changed prefix every chapter is bought again", async () => {
		const { ws, primary } = await flaggedBook();
		// A manual entry joins the core glossary, so every prompt's prefix changes.
		const learned = ws.loadLearned();
		const [, , unused] = learnedFor("zh").glossary.entries;
		if (!learned || !unused) throw new Error("nothing learned");
		const manual = { ...unused, origin: "manual" as const };
		ws.saveLearned({ glossary: { ...learned.glossary, entries: [manual] } }, 0);
		await rebuild(ws);
		expect(ws.loadLearned()?.glossary.entries.map((e) => e.source)).toEqual([manual.source]);

		const plan = translateStep(ws, providerOf(primary), 2, {
			...translateOptions(ws),
			planOnly: true,
		});
		expect(plan.restamped).toEqual([]);
		expect(plan.retranslated).toEqual(range(5, 13));
		const sent = primary.calls.length;
		const run = translateStep(ws, providerOf(primary), 2, translateOptions(ws));
		expect(run.restamped).toEqual([]);
		for (const job of run.jobs) await run.worker(job, signal);
		expect(titles(primary.calls.slice(sent))).toEqual(
			range(5, 13).map((n) => rawChapter("zh", n).title),
		);
	});

	test("U49: the eval report's chapters left are those translate would still buy", async () => {
		const { ws } = await flaggedBook();
		await rebuild(ws);
		ws.store.startRun("eval");
		await writeEvalReport(ws, 4, {
			choice: ws.config.translate,
			judge: null,
			generation: ws.store.clearance(),
		});
		const published = releasedEvalRun(ws, 4);
		if (!published?.current) throw new Error("no current report");
		// 5 to 7 are bought again; 8 to 13 restamp for free; 4 is saved blocked without a call.
		expect(published.report.facts.leftChapters).toBe(3);
	});

	test("a saved row records the hash of the prompt that produced it", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh");
		const { saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary), 1, translateOptions(ws)),
		);
		const [call] = primary.calls;
		if (!call) throw new Error("no call");
		expect(saved?.status === "done" && saved.promptHash).toBe(refusalKey(call));
	});
});

describe("round 6", () => {
	// The gate with a hook that records each attempt, and stops the run at attempt `haltAt`.
	function gated(
		ws: Workspace,
		engines: EngineProvider,
		seen: (request: EngineRequest) => void,
		haltAt = 0,
	) {
		let attempts = 0;
		return clearanceGate(engines, ws.store, 0, async (request) => {
			attempts += 1;
			seen(request);
			if (attempts === haltAt) throw new RunHalted();
		});
	}

	test("U66: the primary's refusal is booked before the fallback asks, which is priced as itself", async () => {
		// A cheap primary and a dearer fallback, as in the finding.
		const ws = book("zh", {
			raw: 4,
			human: 3,
			config: (c) => ({ ...c, translate: { ...c.translate, model: "claude-haiku-5-5" } }),
		});
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("zh");
		const asked: { model: string; costUsd: number; spentUsd: number }[] = [];
		const step = translateStep(
			ws,
			gated(ws, providerOf(primary, fallback), (request) =>
				asked.push({
					model: request.model,
					costUsd: step.attemptCostUsd(request),
					spentUsd: ws.store.totalSpendUsd(),
				}),
			),
			1,
			translateOptions(ws),
		);
		const [job] = step.jobs;
		if (!job) throw new Error("no job");
		// The chapter as a run on the fallback's model prices it.
		const fallbackChoice = ws.config.fallback;
		if (!fallbackChoice) throw new Error("no fallback");
		const onFallback = translateStep(ws, providerOf(fallback), 1, {
			...translateOptions(ws),
			choice: fallbackChoice,
		}).jobs[0]?.estimateUsd;
		await step.worker(job, signal);
		const [first, second] = asked;
		expect(first).toMatchObject({ model: "claude-haiku-5-5", spentUsd: 0 });
		expect(first?.costUsd).toBeCloseTo(job.estimateUsd, 12);
		// The fallback asks with the primary's charge already in the ledger.
		expect(second?.model).toBe("gpt-6.2-sol");
		expect(second?.spentUsd).toBeGreaterThan(0);
		expect(second?.costUsd).toBeCloseTo(onFallback ?? -1, 12);
		expect(second?.costUsd).toBeGreaterThan(10 * job.estimateUsd);
	});

	test("U68: a stop while the fallback waits keeps the primary's refusal and its charge", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("zh");
		const step = translateStep(
			ws,
			gated(ws, providerOf(primary, fallback), () => {}, 2),
			1,
			translateOptions(ws),
		);
		await expect(runFirst(ws, step)).rejects.toBeInstanceOf(RunHalted);
		const saved = ws.store.latestTranslation(4, "translate");
		expect(saved?.status === "refused" && saved.refusedBy).toEqual(["claude-api"]);
		expect(ws.store.spendByPurpose().map((r) => [r.engine, r.calls])).toEqual([["claude-api", 1]]);

		// A plain rerun finishes what was confirmed: the chapter goes to the fallback alone, once.
		const engines = providerOf(primary, fallback);
		const plain = translateStep(ws, engines, 2, translateOptions(ws));
		expect(plain.jobs.map((job) => job.route.map((c) => c.engine))).toEqual([["openai-api"]]);
		const { saved: after } = await runFirst(ws, plain);
		expect(after?.status).toBe("done");
		expect(primary.calls).toHaveLength(1);
		expect(fallback.calls).toHaveLength(1);
		expect(ws.store.spendByPurpose().reduce((n, r) => n + r.calls, 0)).toBe(2);
		expect(translateStep(ws, engines, 3, translateOptions(ws)).jobs).toEqual([]);
	});

	test("a stop while the fallback waits, then a fallback that refuses too: the chapter is refused by both", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("zh", () => ({ kind: "refusal" }));
		const engines = providerOf(primary, fallback);
		const step = translateStep(
			ws,
			gated(ws, engines, () => {}, 2),
			1,
			translateOptions(ws),
		);
		await expect(runFirst(ws, step)).rejects.toBeInstanceOf(RunHalted);
		const { saved } = await runFirst(ws, translateStep(ws, engines, 2, translateOptions(ws)));
		expect(saved?.status === "refused" && saved.refusedBy).toEqual(["claude-api", "openai-api"]);
		expect([primary.calls.length, fallback.calls.length]).toEqual([1, 1]);
		// Nothing is left to ask, plainly or under --retry-refused.
		expect(translateStep(ws, engines, 3, translateOptions(ws)).jobs).toEqual([]);
		const retry = translateStep(ws, engines, 3, translateOptions(ws, { retryRefused: true }));
		expect(retry.jobs).toEqual([]);
	});

	test("a chapter refused while its fallback was missing waits for --retry-refused", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		const fallback = fallbackFake("zh");
		const { saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary), 1, translateOptions(ws)),
		);
		expect(saved?.status === "refused" && saved.refusedBy).toEqual(["claude-api"]);
		// The fallback is set up now; a plain run does not send the chapter, a retry does.
		const engines = providerOf(primary, fallback);
		expect(translateStep(ws, engines, 2, translateOptions(ws)).jobs).toEqual([]);
		const retry = translateStep(ws, engines, 2, translateOptions(ws, { retryRefused: true }));
		expect(retry.jobs.map((job) => job.route.map((c) => c.engine))).toEqual([["openai-api"]]);
	});

	test("U68: a job run again after its fallback failed asks only the fallback", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh", () => ({ kind: "refusal" }));
		let failing = true;
		const fallback = createFakeEngine({
			id: "openai-api",
			respond: (request) => {
				if (!failing) return translating("zh")(request);
				failing = false;
				return {
					kind: "error",
					error: new EngineError("credit-exhausted", "out of credit", { engine: "openai-api" }),
				};
			},
		});
		const step = translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws));
		await expect(runFirst(ws, step)).rejects.toMatchObject({ kind: "credit-exhausted" });
		// Resumed: the controller runs the same job again.
		const { result, saved } = await runFirst(ws, step);
		expect(result.mark).toBe("done");
		expect(saved?.engine).toBe("openai-api");
		expect(primary.calls).toHaveLength(1);
		// The primary's refusal and the fallback's answer; the call refused for credit is not billed.
		expect(ws.store.spendByPurpose().reduce((n, r) => n + r.calls, 0)).toBe(2);
	});

	test("U69: a job's route names only the engines that are usable", () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const primary = primaryFake("zh");
		const fallback = fallbackFake("zh");
		const routeOf = (engines: EngineProvider) =>
			translateStep(ws, engines, 1, translateOptions(ws)).jobs.map((j) =>
				j.route.map((c) => c.model),
			);
		expect(routeOf(providerOf(primary, fallback))).toEqual([["claude-sonnet-5-5", "gpt-6.2-sol"]]);
		expect(routeOf(providerOf(primary))).toEqual([["claude-sonnet-5-5"]]);
	});
});
