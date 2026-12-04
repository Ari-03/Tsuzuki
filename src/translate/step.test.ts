import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { AlignmentGroup, ModelChoice, NovelConfig, SourceLang, Term } from "../core/types.ts";
import { EngineError, type EngineProvider, type EngineRequest } from "../engines/engine.ts";
import { withRetries } from "../engines/factory.ts";
import { createFakeEngine, type FakeReply } from "../engines/fake.ts";
import {
	isSendable,
	learnStep,
	prepassStep,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "../knowledge/index.ts";
import { createRunController } from "../run/controller.ts";
import { HOLDOUT_META_KEY } from "./chapters.ts";
import { type ChapterJob, translateStep, writeEvalReport } from "./index.ts";
import {
	chapterInBody,
	cleanTranslation,
	makeBook,
	providerOf,
	rawChapter,
	TERMS,
} from "./test-book.ts";

const signal = new AbortController().signal;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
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
		alignment?: AlignmentGroup[];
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

const translateOptions = (ws: Workspace, overrides: { retryFlagged?: boolean } = {}) => ({
	purpose: "translate" as const,
	range: null,
	limit: null,
	retryFlagged: overrides.retryFlagged ?? false,
	choice: ws.config.translate,
});

// Runs the step's first job directly through its worker.
async function runFirst(ws: Workspace, step: Step<ChapterJob>) {
	const job = step.jobs[0];
	if (!job) throw new Error("no jobs");
	const result = await step.worker(job, signal);
	return { job, result, saved: ws.store.currentTranslation(job.rawIndex, "translate") };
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

	test("the fallback leaves out a neighbour blocked while the primary call ran", async () => {
		const ws = book("zh", { raw: 6, human: 3 });
		const notes = ws.store.getNotes(5);
		if (!notes) throw new Error("no notes for chapter 5");
		// Chapter 5 is blocked by a concurrent job while chapter 6's primary call is out.
		const primary = createFakeEngine({
			id: "claude-api",
			respond: () => {
				ws.store.saveNotes({
					...notes,
					contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
				});
				return { kind: "refusal" };
			},
		});
		const fallback = fallbackFake("zh");
		const step = translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws));
		const six = step.jobs.find((j) => j.rawIndex === 6);
		if (!six) throw new Error("no job for chapter 6");
		await step.worker(six, signal);
		expect(primary.calls[0]?.body).toContain("Summary of chapter 5.");
		expect(primary.calls[0]?.body).toContain("End of the previous chapter");
		expect(fallback.calls[0]?.body).not.toContain("Summary of chapter 5.");
		expect(fallback.calls[0]?.body).not.toContain("End of the previous chapter");
		expect(fallback.calls[0]?.body).toContain("Summary of chapter 4.");
	});

	test("a chapter flagged while its primary call ran is blocked with no fallback", async () => {
		const ws = book("zh", { raw: 4, human: 3 });
		const notes = ws.store.getNotes(4);
		if (!notes) throw new Error("no notes for chapter 4");
		// A concurrent job flags chapter 4 itself; the primary then gives a generic refusal.
		const primary = createFakeEngine({
			id: "claude-api",
			respond: () => {
				ws.store.saveNotes({
					...notes,
					contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
				});
				return { kind: "refusal" };
			},
		});
		const fallback = fallbackFake("zh");
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(fallback.calls).toHaveLength(0);
		expect(result.mark).toBe("blocked");
		expect(saved?.status).toBe("blocked");
		expect(saved?.attempts).toBe(1);
		expect(result.costUsd).toBeGreaterThan(0);
		expect(result.costUsd).toBeCloseTo(ws.store.totalSpendUsd(), 12);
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
		const ws = book("ko", { raw: 4, human: 3 });
		ws.store.saveNotes({
			rawIndex: 4,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
			model: "claude-haiku-5-5",
			basis: [],
		});
		const primary = primaryFake("ko");
		const fallback = fallbackFake("ko");
		const { result, saved } = await runFirst(
			ws,
			translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws)),
		);
		expect(result).toEqual({ costUsd: 0, mark: "blocked" });
		expect(saved?.status).toBe("blocked");
		expect(primary.calls).toHaveLength(0);
		expect(fallback.calls).toHaveLength(0);
		expect(existsSync(join(ws.paths.chaptersDir, "0004.md"))).toBe(false);
	});
});

test("a chapter whose content check was refused is blocked with its reason and no call", async () => {
	const ws = book("zh", { raw: 5, human: 3 });
	ws.store.saveNotes({
		rawIndex: 4,
		summary: "",
		terms: [],
		contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: true },
		model: "claude-haiku-5-5",
		basis: [],
	});
	const primary = primaryFake("zh");
	const fallback = fallbackFake("zh");
	const step = translateStep(ws, providerOf(primary, fallback), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(ws.store.currentTranslation(4, "translate")).toMatchObject({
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

test("an example whose chapter is flagged or unchecked is absent from every prefix", async () => {
	const ws = book("zh", { raw: 6, human: 3, withoutNotes: [3] });
	ws.store.saveNotes({
		rawIndex: 2,
		summary: "",
		terms: [],
		contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
		model: "claude-haiku-5-5",
		basis: [],
	});
	const example = (n: number) => ({
		rawIndex: n,
		raw: { from: n, to: n },
		source: rawChapter("zh", n).text.split("\n\n")[0] ?? "",
		translation: `Example from chapter ${n}.`,
	});
	ws.saveLearned({ examples: [example(1), example(2), example(3)] });
	const primary = primaryFake("zh");
	const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(primary.calls).toHaveLength(3);
	for (const call of primary.calls) {
		expect(call.prefix).toContain("Example from chapter 1.");
		expect(call.prefix).not.toContain("Example from chapter 2.");
		expect(call.prefix).not.toContain("Example from chapter 3.");
		expect(call.prefix).not.toContain(example(2).source);
		expect(call.prefix).not.toContain(example(3).source);
	}
});

test("a multi-chapter example is dropped when any raw chapter of its group is flagged, or it has no raw range", async () => {
	const ws = book("zh", { raw: 6, human: 3 });
	ws.store.saveNotes({
		rawIndex: 3,
		summary: "",
		terms: [],
		contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
		model: "claude-haiku-5-5",
		basis: [],
	});
	const source = (n: number) => rawChapter("zh", n).text.split("\n\n")[0] ?? "";
	// The examples file is loaded as untyped JSON; older files have no `raw`.
	writeFileSync(
		ws.paths.examples,
		JSON.stringify([
			{ rawIndex: 1, raw: { from: 1, to: 1 }, source: source(1), translation: "Clean one." },
			{ rawIndex: 2, raw: { from: 2, to: 3 }, source: source(2), translation: "Group 2-3." },
			{ rawIndex: 1, source: source(1), translation: "Legacy one." },
		]),
	);
	const primary = primaryFake("zh");
	const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(primary.calls.length).toBeGreaterThan(0);
	for (const call of primary.calls) {
		expect(call.prefix).toContain("Clean one.");
		expect(call.prefix).not.toContain("Group 2-3.");
		expect(call.prefix).not.toContain(source(2));
		expect(call.prefix).not.toContain("Legacy one.");
	}
});

test("an example whose chapter is blocked mid-run leaves the prefix of every later call", async () => {
	const ws = book("zh", { raw: 6, human: 3 });
	ws.saveLearned({
		examples: [
			{
				rawIndex: 4,
				raw: { from: 4, to: 4 },
				source: rawChapter("zh", 4).text.split("\n\n")[0] ?? "",
				translation: "Example from chapter 4.",
			},
		],
	});
	const translate = translating("zh");
	const primary = createFakeEngine({
		id: "claude-api",
		respond: (request) =>
			chapterInBody(request.body).title === rawChapter("zh", 4).title
				? { kind: "refusal", category: "involves a minor" }
				: translate(request),
	});
	const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(ws.store.currentTranslation(4, "translate")?.status).toBe("blocked");
	const [first, ...later] = primary.calls;
	expect(first?.prefix).toContain("Example from chapter 4.");
	expect(later).toHaveLength(2);
	for (const call of later) expect(call.prefix).not.toContain("Example from chapter 4.");
	// The saved row carries the hash of the prefix its call actually used.
	const five = ws.store.currentTranslation(5, "translate");
	expect(five).toMatchObject({ status: "done", prefixHash: sha(later[0]?.prefix ?? "") });
});

// Saves chapter `n`'s notes again with the minors flag set, as a concurrent minors refusal would.
function flagForMinors(ws: Workspace, n: number) {
	const notes = ws.store.getNotes(n);
	if (!notes) throw new Error(`no notes for chapter ${n}`);
	ws.store.saveNotes({
		...notes,
		contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
	});
}

test("an example whose raw range is reversed or leaves out its own chapter never passes", async () => {
	const ws = book("zh", { raw: 6, human: 3 });
	flagForMinors(ws, 5);
	const source = rawChapter("zh", 5).text.split("\n\n")[0] ?? "";
	// The examples file is loaded as untyped JSON, so any range can come back.
	writeFileSync(
		ws.paths.examples,
		JSON.stringify([
			{ rawIndex: 5, raw: { from: 5, to: 4 }, source, translation: "Reversed range." },
			{ rawIndex: 5, raw: { from: 4, to: 4 }, source, translation: "Range without 5." },
			{ rawIndex: 1, raw: { from: 0, to: 1 }, source, translation: "Range from 0." },
		]),
	);
	expect(isSendable(ws.store, { from: 5, to: 4 })).toBe(false);
	expect(isSendable(ws.store, { from: 0, to: 0 })).toBe(false);
	const primary = primaryFake("zh");
	const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(primary.calls.length).toBeGreaterThan(0);
	for (const call of primary.calls) {
		expect(call.prefix).not.toContain("Reversed range.");
		expect(call.prefix).not.toContain("Range without 5.");
		expect(call.prefix).not.toContain("Range from 0.");
		expect(call.prefix).not.toContain(source);
	}
});

test("an example with a fractional rawIndex never passes, even inside a clean range", async () => {
	const ws = book("zh", { raw: 6, human: 3 });
	const source = rawChapter("zh", 1).text.split("\n\n")[1] ?? "";
	writeFileSync(
		ws.paths.examples,
		JSON.stringify([
			{ rawIndex: 1.5, raw: { from: 1, to: 2 }, source, translation: "Fractional index." },
		]),
	);
	expect(isSendable(ws.store, { from: 1, to: 2 })).toBe(true);
	const primary = primaryFake("zh");
	const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
	for (const job of step.jobs) await step.worker(job, signal);
	expect(primary.calls.length).toBeGreaterThan(0);
	for (const call of primary.calls) {
		expect(call.prefix).not.toContain("Fractional index.");
		expect(call.prefix).not.toContain("chapter 1.5");
	}
});

describe("prepass terms of a chapter refused later", () => {
	const unique: Term = {
		source: "玄冰剑",
		rendering: "Frost Sword",
		type: "item",
		gender: "unknown",
		aliases: [],
	};
	const shared: Term = { ...unique, source: "白鹤", rendering: "White Crane" };

	// A 7-chapter book where chapter 5 names `unique` (only there) and `shared` (also in 6),
	// merged into the glossary by a prepass while chapter 5 was clean.
	async function bookWithTerms() {
		const ws = book("zh", { raw: 7, human: 3 });
		const termsOf = new Map([
			[5, [unique, shared]],
			[6, [shared]],
		]);
		for (const [n, terms] of termsOf) {
			const notes = ws.store.getNotes(n);
			if (!notes) throw new Error(`no notes for chapter ${n}`);
			ws.store.saveNotes({ ...notes, terms });
		}
		await prepass(ws);
		expect(glossaryOf(ws).map((e) => e.source)).toContain(unique.source);
		return ws;
	}
	const prepass = (ws: Workspace) =>
		prepassStep(ws, providerOf(createFakeEngine()), 1, null).finish?.(signal);
	const glossaryOf = (ws: Workspace) => ws.loadLearned()?.glossary.entries ?? [];
	const translate = translating("zh");
	// Refuses chapter 5 for minors, translates every other chapter.
	const refusingFive = () =>
		createFakeEngine({
			id: "claude-api",
			respond: (request) =>
				chapterInBody(request.body).title === rawChapter("zh", 5).title
					? { kind: "refusal", category: "involves a minor" }
					: translate(request),
		});

	test("a second prepass drops the term and recounts the shared one; chapter 7's prefix lacks it", async () => {
		const ws = await bookWithTerms();
		const primary = refusingFive();
		const five = translateStep(ws, providerOf(primary), 1, {
			...translateOptions(ws),
			range: { from: 5, to: 5 },
		});
		for (const job of five.jobs) await five.worker(job, signal);
		expect(ws.store.currentTranslation(5, "translate")?.status).toBe("blocked");

		await prepass(ws);
		const entries = glossaryOf(ws);
		expect(entries.map((e) => e.source)).not.toContain(unique.source);
		expect(entries.find((e) => e.source === shared.source)).toMatchObject({
			chapterCount: 1,
			firstSeen: 6,
		});
		// Human entries stay.
		expect(entries.map((e) => e.source)).toEqual(expect.arrayContaining(TERMS.zh.map(([s]) => s)));

		const seven = translateStep(ws, providerOf(primary), 2, {
			...translateOptions(ws),
			range: { from: 7, to: 7 },
		});
		for (const job of seven.jobs) await seven.worker(job, signal);
		const last = primary.calls.at(-1);
		expect(chapterInBody(last?.body ?? "").title).toBe(rawChapter("zh", 7).title);
		expect(last?.prefix).toContain(shared.rendering);
		expect(last?.prefix).not.toContain(unique.source);
		expect(last?.prefix).not.toContain(unique.rendering);
	});

	test("a chapter refused mid-run drops its unique terms from every later call", async () => {
		const ws = await bookWithTerms();
		const primary = refusingFive();
		const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
		for (const job of step.jobs) await step.worker(job, signal);
		expect(ws.store.currentTranslation(5, "translate")?.status).toBe("blocked");
		const [four, fiveCall, ...later] = primary.calls;
		expect(four?.prefix).toContain(unique.rendering);
		expect(fiveCall?.prefix).toContain(unique.rendering);
		expect(later).toHaveLength(2);
		for (const call of later) {
			expect(call.prefix).toContain(shared.rendering);
			expect(call.prefix).not.toContain(unique.source);
			expect(call.prefix).not.toContain(unique.rendering);
			expect(call.body).not.toContain(unique.source);
		}
		const sixRow = ws.store.currentTranslation(6, "translate");
		expect(sixRow).toMatchObject({ status: "done", prefixHash: sha(later[0]?.prefix ?? "") });
	});
	// Replaces chapter `n`'s note terms.
	function setTerms(ws: Workspace, n: number, terms: Term[]) {
		const notes = ws.store.getNotes(n);
		if (!notes) throw new Error(`no notes for chapter ${n}`);
		ws.store.saveNotes({ ...notes, terms });
	}
	// Translates chapter 7 and returns its call.
	async function seventhCall(ws: Workspace) {
		const primary = primaryFake("zh");
		const step = translateStep(ws, providerOf(primary), 2, {
			...translateOptions(ws),
			range: { from: 7, to: 7 },
		});
		for (const job of step.jobs) await step.worker(job, signal);
		const call = primary.calls.at(-1);
		expect(chapterInBody(call?.body ?? "").title).toBe(rawChapter("zh", 7).title);
		return call;
	}
	const blackIce: Term = { ...unique, source: "玄冰", rendering: "Black Ice" };

	test("a clean chapter naming only an alias keeps no entry the flagged chapter alone names", async () => {
		const ws = book("zh", { raw: 7, human: 3 });
		setTerms(ws, 5, [{ ...unique, aliases: [blackIce.source] }]);
		setTerms(ws, 6, [blackIce]);
		await prepass(ws);
		expect(glossaryOf(ws).map((e) => e.source)).toContain(unique.source);
		flagForMinors(ws, 5);
		const call = await seventhCall(ws);
		expect(call?.prefix).toContain(`${blackIce.source} → ${blackIce.rendering}`);
		expect(call?.prefix).not.toContain(unique.source);
		expect(call?.prefix).not.toContain(unique.rendering);
	});

	test("a second prepass routes no clean alias into the flagged chapter's entry", async () => {
		const ws = book("zh", { raw: 7, human: 3 });
		setTerms(ws, 5, [{ ...unique, aliases: [blackIce.source] }]);
		await prepass(ws);
		setTerms(ws, 6, [blackIce]);
		flagForMinors(ws, 5);
		await prepass(ws);
		const entries = glossaryOf(ws);
		expect(entries.map((e) => e.source)).not.toContain(unique.source);
		expect(entries.find((e) => e.source === blackIce.source)).toMatchObject({
			rendering: blackIce.rendering,
			aliases: [],
			chapterCount: 1,
			firstSeen: 6,
		});
		expect((await seventhCall(ws))?.prefix).not.toContain(unique.source);
	});

	test("an entry a clean chapter still names carries only the clean rendering", async () => {
		const ws = book("zh", { raw: 7, human: 3 });
		setTerms(ws, 5, [unique]);
		setTerms(ws, 6, [{ ...unique, rendering: "Ice Blade" }]);
		await prepass(ws);
		// A 1-1 tie goes to the earlier chapter.
		expect(glossaryOf(ws).find((e) => e.source === unique.source)?.rendering).toBe("Frost Sword");
		flagForMinors(ws, 5);
		const call = await seventhCall(ws);
		expect(call?.prefix).toContain(`${unique.source} → Ice Blade`);
		expect(call?.prefix).not.toContain(unique.rendering);
	});

	test("a training chapter naming the term keeps no entry built from the flagged holdout chapter", async () => {
		const ws = book("zh", { raw: 7, human: 3, holdoutFrom: 4 });
		setTerms(ws, 2, [unique]);
		setTerms(ws, 5, [unique]);
		await prepass(ws);
		expect(glossaryOf(ws).find((e) => e.source === unique.source)).toMatchObject({
			chapterCount: 1,
			firstSeen: 5,
		});
		flagForMinors(ws, 5);
		const call = await seventhCall(ws);
		expect(call?.prefix).not.toContain(unique.source);
		expect(call?.prefix).not.toContain(unique.rendering);
	});

	test("a voice learned for the flagged chapter's character leaves the prefix", async () => {
		const ws = await bookWithTerms();
		const learned = ws.loadLearned();
		const character = learned?.glossary.entries.find((e) => e.source === unique.source);
		if (!character) throw new Error("no entry for the unique term");
		const voice = { source: unique.source, name: unique.rendering, voice: "Cold." };
		ws.saveLearned({
			voices: [
				...(learned?.voices ?? []),
				{ ...voice, basis: character.basis },
				// Its call's other sheets go with it, since each may draw on every character.
				{
					...voice,
					source: "王明",
					name: "Wang Ming",
					voice: "Calls the sword cold.",
					basis: character.basis,
				},
			],
		});
		flagForMinors(ws, 5);
		const call = await seventhCall(ws);
		expect(call?.prefix).toContain("Terse and dry.");
		expect(call?.prefix).not.toContain("Cold.");
		expect(call?.prefix).not.toContain("Calls the sword cold.");
		expect(call?.prefix).not.toContain(unique.source);
	});

	test("voices learned while chapter 5 supplied a rendering leave the prefix once it is flagged", async () => {
		// Chapters 5 and 6 render one character differently; the 1-1 tie goes to chapter 5.
		const ws = book("zh", { raw: 7, human: 3, holdoutFrom: 4 });
		const frost: Term = { ...unique, type: "character" };
		setTerms(ws, 5, [frost]);
		setTerms(ws, 6, [{ ...frost, rendering: "Ice Blade" }]);
		await prepass(ws);
		const learner = createFakeEngine({
			respond: (request) => {
				if (request.json === TERMS_SCHEMA) return { kind: "ok", text: '{"terms":[]}' };
				if (request.json === STYLE_SCHEMA) {
					return { kind: "ok", text: '{"styleGuide":"Plain.","examples":[]}' };
				}
				// One sheet per character asked for, named with the rendering it was given.
				const voices = [...request.body.matchAll(/^## (\S+) → (.+) \(/gmu)].map((m) => ({
					source: m[1],
					name: m[2],
					voice: `Voice of ${m[2]}.`,
				}));
				return { kind: "ok", text: JSON.stringify({ voices }) };
			},
		});
		const learning = learnStep(ws, () => ({ kind: "ready", engine: learner }), 1, { holdout: 0 });
		for (const job of learning.jobs) await learning.worker(job, signal);
		await learning.finish?.(signal);
		const voicesCall = learner.calls.find((c) => c.json === VOICES_SCHEMA);
		expect(voicesCall?.body).toContain(`## ${frost.source} → ${frost.rendering}`);
		expect(ws.loadLearned()?.voices.map((v) => v.name)).toContain(frost.rendering);

		flagForMinors(ws, 5);
		const call = await seventhCall(ws);
		expect(call?.prefix).toContain(`${frost.source} → Ice Blade`);
		expect(call?.prefix).not.toContain(frost.rendering);
	});

	test("a retry of a flagged chapter repeats no glossary finding for a rendering flagged since", async () => {
		// Chapter 5 alone names 竹林, which every chapter's text contains.
		const ws = book("zh", { raw: 7, human: 3 });
		const grove: Term = { ...unique, source: "竹林", rendering: "Bamboo Grove", type: "place" };
		setTerms(ws, 5, [grove]);
		await prepass(ws);
		const seven = { ...translateOptions(ws), range: { from: 7, to: 7 } };
		// Leaves CJK in the output (a flag) and misses the provisional rendering (a warn).
		const flagging = primaryFake("zh", (text) => ({ kind: "ok", text: `${text} 王明` }));
		const first = translateStep(ws, providerOf(flagging), 1, seven);
		for (const job of first.jobs) await first.worker(job, signal);
		const row = ws.store.currentTranslation(7, "translate");
		expect(row?.status).toBe("flagged");
		expect(row?.status === "flagged" && row.findings).toContainEqual(
			expect.objectContaining({ check: "glossary-missing", expected: grove.rendering }),
		);

		flagForMinors(ws, 5);
		const clean = primaryFake("zh");
		const retry = translateStep(ws, providerOf(clean), 2, { ...seven, retryFlagged: true });
		for (const job of retry.jobs) await retry.worker(job, signal);
		expect(clean.calls).toHaveLength(1);
		const [call] = clean.calls;
		// The first attempt's prompt carried chapter 5's entry, so none of its findings is repeated.
		expect(call?.body).not.toContain("The last attempt had these problems");
		expect(call?.body).not.toContain(grove.rendering);
		expect(call?.prefix).not.toContain(grove.rendering);
	});

	test("the content check of a later prepass sends no term of the flagged chapter", async () => {
		const ws = book("zh", { raw: 8, human: 3, withoutNotes: [8] });
		setTerms(ws, 5, [unique]);
		await prepass(ws);
		expect(glossaryOf(ws).map((e) => e.source)).toContain(unique.source);
		flagForMinors(ws, 5);
		const notes = {
			summary: "Notes.",
			terms: [],
			contentFlags: { sexualContent: "none", minorsInSexualContent: false },
		};
		const cheap = createFakeEngine({
			id: ws.config.cheap.engine,
			respond: () => ({ kind: "ok", text: JSON.stringify(notes) }),
		});
		const step = prepassStep(ws, providerOf(cheap), 2, null);
		expect(step.jobs).toHaveLength(1);
		for (const job of step.jobs) await step.worker(job, signal);
		expect(cheap.calls).toHaveLength(1);
		expect(cheap.calls[0]?.body).toContain(rawChapter("zh", 8).title);
		expect(cheap.calls[0]?.prefix).not.toContain(unique.source);
		expect(cheap.calls[0]?.prefix).not.toContain(unique.rendering);
	});
});

describe("provider retries", () => {
	const rateLimited = (): FakeReply => ({
		kind: "error",
		error: new EngineError("rate-limited", "slow down", {
			engine: "claude-api",
			retryAfterMs: 0,
		}),
	});
	// The production wrapping: the real factory's retry layer over a fake.
	const retried = (engine: ReturnType<typeof createFakeEngine>): EngineProvider => {
		const wrapped = withRetries(engine, 0);
		return (id) =>
			id === engine.id
				? { kind: "ready", engine: wrapped }
				: { kind: "unavailable", id, reason: "no fake" };
	};

	test("a retry after a rate limit leaves out the example and summary of a chapter flagged during backoff", async () => {
		const ws = book("zh", { raw: 6, human: 3 });
		ws.saveLearned({
			examples: [
				{
					rawIndex: 5,
					raw: { from: 5, to: 5 },
					source: rawChapter("zh", 5).text.split("\n\n")[0] ?? "",
					translation: "Example from chapter 5.",
				},
			],
		});
		const translate = translating("zh");
		// Chapter 6's first attempt is rate limited; chapter 5 is flagged before the retry.
		const primary = createFakeEngine({
			id: "claude-api",
			respond: (request, call) => {
				if (call > 0) return translate(request);
				flagForMinors(ws, 5);
				return rateLimited();
			},
		});
		const step = translateStep(ws, retried(primary), 1, {
			...translateOptions(ws),
			range: { from: 6, to: 6 },
		});
		const [six] = step.jobs;
		if (!six) throw new Error("no job for chapter 6");
		await step.worker(six, signal);
		const [first, retry] = primary.calls;
		expect(primary.calls).toHaveLength(2);
		expect(first?.prefix).toContain("Example from chapter 5.");
		expect(first?.body).toContain("Summary of chapter 5.");
		expect(retry?.prefix).not.toContain("Example from chapter 5.");
		expect(retry?.body).not.toContain("Summary of chapter 5.");
		expect(retry?.body).not.toContain("End of the previous chapter");
		expect(retry?.body).toContain("Summary of chapter 4.");
		expect(ws.store.currentTranslation(6, "translate")).toMatchObject({
			status: "done",
			attempts: 1,
			prefixHash: sha(retry?.prefix ?? ""),
		});
	});

	test("a chapter flagged during backoff is saved blocked with no further call", async () => {
		const ws = book("zh", { raw: 6, human: 3 });
		const primary = createFakeEngine({
			id: "claude-api",
			respond: () => {
				flagForMinors(ws, 6);
				return rateLimited();
			},
		});
		const step = translateStep(ws, retried(primary), 1, {
			...translateOptions(ws),
			range: { from: 6, to: 6 },
		});
		const [six] = step.jobs;
		if (!six) throw new Error("no job for chapter 6");
		const result = await step.worker(six, signal);
		expect(primary.calls).toHaveLength(1);
		expect(result).toEqual({ costUsd: 0, mark: "blocked" });
		expect(ws.store.currentTranslation(6, "translate")).toMatchObject({
			status: "blocked",
			reason: "minors-in-sexual-content",
			attempts: 0,
		});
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
		const ws = book("zh", { raw: 6, human: 3, withoutNotes: [5] });
		ws.store.saveNotes({
			rawIndex: 3,
			summary: "Summary of the blocked chapter.",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
			model: "claude-haiku-5-5",
			basis: [],
		});
		const primary = primaryFake("zh");
		const step = translateStep(ws, providerOf(primary), 1, translateOptions(ws));
		expect(step.jobs.map((j) => j.rawIndex)).toEqual([4, 6]);
		for (const job of step.jobs) await step.worker(job, signal);
		const [four, six] = primary.calls.map((c) => c.body);
		expect(four).not.toContain("Summary of the blocked chapter.");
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
		expect(ws.store.currentTranslation(4, "eval")?.status).toBe("blocked");
		const five = primary.calls.find((c) => chapterInBody(c.body).title.includes("5"));
		expect(five?.body).not.toContain("End of the previous chapter");
		expect(five?.body).not.toContain("Summary of chapter 4.");

		const high = { ...ws.config.translate, effort: "high" as const };
		const again = translateStep(ws, providerOf(primary), 2, { ...evalOptions, choice: high });
		const calls = primary.calls.length;
		for (const job of again.jobs) await again.worker(job, signal);
		expect(primary.calls.filter((c) => chapterInBody(c.body).title.includes("4"))).toHaveLength(1);
		expect(primary.calls.length).toBe(calls + 1);
		expect(ws.store.currentTranslation(4, "eval")).toMatchObject({
			status: "blocked",
			attempts: 0,
		});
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
		expect(ws.store.currentTranslation(4, "eval")?.engine).toBe("openai-api");
		expect(translateStep(ws, engines, 2, evalOptions).jobs).toEqual([]);
		const high = { ...ws.config.translate, effort: "high" as const };
		const higher = translateStep(ws, engines, 2, { ...evalOptions, choice: high });
		expect(higher.jobs.map((j) => j.rawIndex)).toEqual([4]);
		expect((await writeEvalReport(ws, 2, { choice: high, judge: null })).rows).toEqual([]);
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
		expect(ws.store.currentTranslation(3, "eval")?.status).toBe("done");
		expect(ws.store.currentTranslation(3, "translate")).toBeNull();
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

	const judging = (ws: Workspace) => {
		const judge = createFakeEngine({
			id: "openai-api",
			respond: () => ({
				kind: "ok",
				text: JSON.stringify({ accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] }),
			}),
		});
		const report = writeEvalReport(ws, 2, {
			choice: ws.config.translate,
			judge: {
				engines: providerOf(judge),
				choice: ws.config.fallback ?? ws.config.translate,
				signal,
			},
		});
		return { judge, report };
	};

	test("a group whose eval prompt carried a chapter flagged since is not sent to the judge", async () => {
		// One summary and the tail: chapter 4's prompt carries chapter 3, chapter 5's chapter 4.
		const ws = book("zh", {
			raw: 7,
			human: 5,
			holdoutFrom: 4,
			config: (c) => ({ ...c, context: { ...c.context, summaries: 1 } }),
		});
		const step = translateStep(ws, providerOf(primaryFake("zh")), 1, {
			...translateOptions(ws),
			purpose: "eval",
		});
		for (const job of step.jobs) await step.worker(job, signal);
		flagForMinors(ws, 3);
		const { judge, report } = judging(ws);
		const { rows } = await report;
		expect(judge.calls).toHaveLength(1);
		expect(judge.calls.some((c) => c.body.includes(rawChapter("zh", 4).text.trim()))).toBe(false);
		expect(rows.find((r) => r.rawIndex === 4)?.judge).toMatchObject({ kind: "failed" });
		expect(rows.find((r) => r.rawIndex === 5)?.judge).toMatchObject({ kind: "scored" });
	});

	test("a group flagged after its eval translation is not sent to the judge", async () => {
		const ws = await evaluated("zh");
		// Chapter 5, not 4: chapter 5's eval prompt carried chapter 4, so flagging 4 would hold both.
		const notes = ws.store.getNotes(5);
		if (!notes) throw new Error("no notes");
		ws.store.saveNotes({
			...notes,
			contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
		});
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
		});
		expect(judge.calls).toHaveLength(1);
		expect(judge.calls.some((c) => c.body.includes(rawChapter("zh", 5).text.trim()))).toBe(false);
		expect(rows.find((r) => r.rawIndex === 5)?.judge).toMatchObject({ kind: "failed" });
		expect(rows.find((r) => r.rawIndex === 4)?.judge).toMatchObject({ kind: "scored" });
		expect(readFileSync(reportPath, "utf8")).toContain("- Raw 5: not sent");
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
	// Changing a human chapter clears the alignment and the holdout marker; learn would redo both.
	ws.store.saveAlignment(alignment);
	ws.store.setMeta(HOLDOUT_META_KEY, "4");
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
	const { rows } = await writeEvalReport(ws, 2, {
		choice: ws.config.translate,
		judge: {
			engines: providerOf(judge),
			choice: ws.config.fallback ?? ws.config.translate,
			signal,
		},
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
	const usage = [1, 2, 3, 4, 5, 6].map((i) => ws.store.currentTranslation(i, "translate")?.usage);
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
	// Learns for real with `termsFor` as each group's terms reply.
	async function learnFor(ws: Workspace, termsFor: (group: number) => Term[]) {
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
		const learning = learnStep(ws, () => ({ kind: "ready", engine: learner }), 1, { holdout: 0 });
		for (const job of learning.jobs) await learning.worker(job, signal);
		await learning.finish?.(signal);
		return learner;
	}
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

	test("a training chapter flagged after learn takes its human entry, the style guide and the voices with it", async () => {
		const ws = trainingBook();
		// Group 2 alone names 秘师; groups 1 and 3 name 王明, whose voice lines are sampled
		// from every group, 2 included.
		const learner = await learnFor(ws, (group) => (group === 2 ? [masterQing] : [wangMing]));
		const voicesCall = learner.calls.find((c) => c.json === VOICES_SCHEMA);
		expect(voicesCall?.body).toContain("## 秘师 → Master Qing");
		expect(voicesCall?.body).toContain("Wang Ming met Azure Cloud Sect");
		const before = await translated(ws, 6);
		expect(before.prefix).toContain("STYLE FROM TRAINING.");
		expect(before.prefix).toContain("Voice of Wang Ming.");
		expect(before.prefix).toContain("Master Qing");

		// A raw reimport and its re-check, or a refusal, flags training chapter 2.
		flagForMinors(ws, 2);
		const after = await translated(ws, 7);
		const sent = `${after.prefix}\n${after.body}`;
		expect(sent).not.toContain("Master Qing");
		expect(sent).not.toContain("STYLE FROM TRAINING.");
		expect(sent).not.toContain("Voice of");
		// 王明 itself was seen only in chapters 1 and 3, so it stays.
		expect(after.prefix).toContain("王明 → Wang Ming");
	});

	test("a learn rerun after the split changes builds no entry from a training group flagged since", async () => {
		const ws = trainingBook();
		await learnFor(ws, (group) => (group === 2 ? [masterQing, wangMing] : [wangMing]));
		ws.store.setMeta("holdout_raw_from", "3");
		flagForMinors(ws, 2);
		const learner = await learnFor(ws, () => {
			throw new Error("stored terms are reused");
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
		await learnFor(ws, () => [{ ...unique, source: "竹林", rendering: "CleanName" }]);
		const promoted = ws.loadLearned()?.glossary.entries.find((e) => e.source === unique.source);
		expect(promoted).toMatchObject({ origin: "human", rendering: "CleanName" });
		expect((await translated(ws, 7)).prefix).toContain("独有名字 → CleanName");

		flagForMinors(ws, 5);
		const after = await translated(ws, 8);
		for (const text of ["独有名字", "秘密别名", "Voice of CleanName"]) {
			expect(`${after.prefix}\n${after.body}`).not.toContain(text);
		}
	});

	test("a retry note quoting a neighbour's summary is not sent once the neighbour is flagged", async () => {
		const ws = book("zh", { raw: 8, human: 3 });
		const notes = ws.store.getNotes(7);
		if (!notes) throw new Error("no notes for chapter 7");
		ws.store.saveNotes({ ...notes, summary: "秘密摘要内容" });
		const eight = { ...translateOptions(ws), range: { from: 8, to: 8 } };
		// The first attempt copies chapter 7's summary, sent as the story so far, untranslated.
		const echoing = primaryFake("zh", (text) => ({ kind: "ok", text: `${text} 秘密摘要内容` }));
		const first = translateStep(ws, providerOf(echoing), 1, eight);
		for (const job of first.jobs) await first.worker(job, signal);
		expect(echoing.calls[0]?.body).toContain("Chapter 7: 秘密摘要内容");
		const row = ws.store.currentTranslation(8, "translate");
		expect(row?.status === "flagged" && row.findings).toContainEqual(
			expect.objectContaining({ check: "leftover-cjk", samples: ["秘密摘要内容"] }),
		);

		flagForMinors(ws, 7);
		const clean = primaryFake("zh");
		const retry = translateStep(ws, providerOf(clean), 2, { ...eight, retryFlagged: true });
		for (const job of retry.jobs) await retry.worker(job, signal);
		expect(clean.calls).toHaveLength(1);
		expect(clean.calls[0]?.body).not.toContain("秘密摘要内容");
		expect(clean.calls[0]?.body).not.toContain("The last attempt had these problems");
	});

	test("learned data and notes without a recorded basis are never sent", async () => {
		const ws = book("zh", { raw: 7, human: 3 });
		const learned = ws.loadLearned();
		if (!learned) throw new Error("nothing learned");
		// Files and rows an older Tsuzuki wrote: no basis on the entries, the guide or notes 6.
		const entries = learned.glossary.entries.map(({ basis: _, ...entry }) => entry);
		writeFileSync(ws.paths.glossary, JSON.stringify({ ...learned.glossary, entries }));
		ws.saveLearned({ styleBasis: null });
		const notes = ws.store.getNotes(6);
		if (!notes) throw new Error("no notes for chapter 6");
		ws.store.saveNotes({ ...notes, basis: null });
		const call = await translated(ws, 7);
		const sent = `${call.prefix}\n${call.body}`;
		expect(sent).not.toContain(learned.styleGuide);
		expect(sent).not.toContain(`${TERMS.zh[0][0]} → ${TERMS.zh[0][1]}`);
		expect(sent).not.toContain("Summary of chapter 6.");
		expect(sent).toContain("Summary of chapter 5.");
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
		basis: [{ from: 2, to: 2 }],
		acceptedRenderings: [],
		reading: null,
		allowShort: false,
		chapterCount: 1,
		firstSeen: 2,
		note: null,
	};
	// Clean notes for the chapter in the request, with `summary`.
	const noting = (summary: (rawIndex: number) => string) => (request: EngineRequest) => ({
		kind: "ok" as const,
		text: JSON.stringify({
			summary: summary(Number(/^Chapter (\d+):/.exec(request.body)?.[1])),
			terms: [],
			contentFlags: { sexualContent: "none", minorsInSexualContent: false },
		}),
	});
	const withSecret = (ws: Workspace) => {
		const glossary = ws.loadLearned()?.glossary;
		if (!glossary) throw new Error("no glossary");
		ws.saveLearned({ glossary: { ...glossary, entries: [...glossary.entries, secret] } });
	};

	test("is read before every call, so an entry whose chapter is flagged mid-run leaves the next one", async () => {
		const ws = book("zh", { raw: 7, human: 3, withoutNotes: [5, 6] });
		withSecret(ws);
		const notes = noting(() => "Notes.");
		const cheap = createFakeEngine({
			respond: (request, call) => {
				if (call === 0) flagForMinors(ws, 2);
				return notes(request);
			},
		});
		const step = prepassStep(ws, providerOf(cheap), 1, { from: 5, to: 6 });
		for (const job of step.jobs) await step.worker(job, signal);
		expect(cheap.calls).toHaveLength(2);
		expect(cheap.calls[0]?.prefix).toContain("秘传 → Secret Art");
		expect(cheap.calls[1]?.prefix).not.toContain("Secret Art");
	});

	test("carries no prepass entry", async () => {
		const ws = book("zh", { raw: 7, human: 3, withoutNotes: [7] });
		const notes = ws.store.getNotes(5);
		if (!notes) throw new Error("no notes for chapter 5");
		const frost: Term = { ...secret, source: "玄冰剑", rendering: "Frost Sword" };
		ws.store.saveNotes({ ...notes, terms: [frost] });
		await prepassStep(ws, providerOf(createFakeEngine()), 1, null).finish?.(signal);
		expect(ws.loadLearned()?.glossary.entries.map((e) => e.source)).toContain(frost.source);
		const cheap = createFakeEngine({ respond: noting(() => "Notes.") });
		const step = prepassStep(ws, providerOf(cheap), 1, { from: 7, to: 7 });
		for (const job of step.jobs) await step.worker(job, signal);
		expect(cheap.calls[0]?.prefix).toContain(`${TERMS.zh[0][0]} → ${TERMS.zh[0][1]}`);
		expect(cheap.calls[0]?.prefix).not.toContain("Frost Sword");
	});

	test("notes written with an entry of a chapter flagged since send no summary", async () => {
		const ws = book("zh", { raw: 8, human: 3, withoutNotes: [6] });
		withSecret(ws);
		const cheap = createFakeEngine({ respond: noting((n) => `Chapter ${n} uses the Secret Art.`) });
		const step = prepassStep(ws, providerOf(cheap), 1, { from: 6, to: 6 });
		for (const job of step.jobs) await step.worker(job, signal);
		expect(ws.store.getNotes(6)?.basis).toEqual([
			{ from: 2, to: 2 },
			{ from: 6, to: 6 },
		]);
		const bodyOf = async (n: number) => {
			const primary = primaryFake("zh");
			const step = translateStep(ws, providerOf(primary), 2, {
				...translateOptions(ws),
				range: { from: n, to: n },
			});
			for (const job of step.jobs) await step.worker(job, signal);
			return primary.calls[0]?.body ?? "";
		};
		expect(await bodyOf(7)).toContain("Chapter 6 uses the Secret Art.");
		flagForMinors(ws, 2);
		const body = await bodyOf(8);
		expect(body).not.toContain("Secret Art");
		// Chapter 6 itself is clean, so the summaries around it still go.
		expect(body).toContain("Chapter 7: ");
	});
});
