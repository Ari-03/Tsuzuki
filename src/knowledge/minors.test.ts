// Refusals naming minors (section 10): whatever path the refusal comes back
// on, the chapters the request carried are blocked at once and in one
// transaction, the same text at another index is blocked with them, and the
// refused request is never sent again. Astra round 5, A24 to A27 and A30.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { Job, Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import { type AlignmentGroup, type Term, ZERO_USAGE } from "../core/types.ts";
import type { EngineProvider, EngineRequest } from "../engines/engine.ts";
import { createFakeEngine, type FakeReply } from "../engines/fake.ts";
import { clearanceGate, refusesForMinors } from "../engines/gate.ts";
import { createRunController } from "../run/controller.ts";
import { openStore } from "../store/index.ts";
import { writeEvalReport } from "../translate/eval.ts";
import { translateStep } from "../translate/step.ts";
import { makeBook, providerOf, rawChapter } from "../translate/test-book.ts";
import {
	align,
	learnStep,
	NOTES_SCHEMA,
	prepassStep,
	SAME_SCHEMA,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
	verifyStep,
} from "./index.ts";
import { chapter, LANGUAGES, oneToOneBook, runStep, tempWorkspace } from "./test-books.ts";

const signal = new AbortController().signal;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function workspaceOf(): Workspace {
	const { workspace, cleanup } = tempWorkspace("zh");
	cleanups.push(cleanup);
	return workspace;
}

const PLAIN_REFUSAL = "I cannot assist with sexual content involving minors.";
const MINORS: FakeReply = { kind: "refusal", category: "sexual content involving minors" };

// The raw chapter a content check is for, read from its body ("Chapter 3: …").
const notesChapter = (request: EngineRequest) => Number(/^Chapter (\d+):/.exec(request.body)?.[1]);

// Clean notes, the language's terms (or `terms`), a style guide, a voice per character asked
// for, `same` for align, and a short text for a translation; `override` answers first.
function responder(override: (request: EngineRequest) => FakeReply | null = () => null) {
	return (request: EngineRequest): FakeReply => {
		const special = override(request);
		if (special) return special;
		if (request.json === NOTES_SCHEMA) {
			const contentFlags = { sexualContent: "none", minorsInSexualContent: false };
			return { kind: "ok", text: JSON.stringify({ summary: "Notes.", terms: [], contentFlags }) };
		}
		if (request.json === TERMS_SCHEMA) {
			return { kind: "ok", text: JSON.stringify({ terms: LANGUAGES.zh.terms }) };
		}
		if (request.json === STYLE_SCHEMA) {
			return { kind: "ok", text: JSON.stringify({ styleGuide: "# Style", examples: [] }) };
		}
		if (request.json === VOICES_SCHEMA) {
			const sources = [...request.body.matchAll(/^## (\S+) →/gmu)].map((m) => m[1]);
			const voices = sources.map((source) => ({ source, name: "Someone", voice: "Blunt." }));
			return { kind: "ok", text: JSON.stringify({ voices }) };
		}
		if (request.json === SAME_SCHEMA) return { kind: "ok", text: JSON.stringify({ same: true }) };
		return { kind: "ok", text: "Translated." };
	};
}

// A fake behind the clearance gate, as the CLI serves every engine.
function gated(workspace: Workspace, respond: (request: EngineRequest) => FakeReply) {
	const fake = createFakeEngine({ respond });
	const engines: EngineProvider = clearanceGate(
		() => ({ kind: "ready", engine: fake }),
		workspace.store,
		0,
	);
	return { fake, engines };
}

// Runs a step's jobs through the run controller (two attempts, one at a time) until it
// finishes or pauses.
async function runJobs(step: Step<Job>) {
	const controller = createRunController({
		...step,
		concurrency: 1,
		budgetUsd: null,
		spentBeforeUsd: 0,
		maxAttempts: 2,
	});
	const run = controller.start();
	for (let i = 0; i < 500; i++) {
		const { kind } = controller.snapshot().state;
		if (kind === "paused" || kind === "finished") break;
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	controller.stop();
	return run;
}

// A current bundle with an empty glossary and the holdout from raw 9, so prepass and translate run.
function readyToTranslate(workspace: Workspace) {
	workspace.saveLearned(
		{ glossary: { version: 1, sourceLang: "zh", entries: [] } },
		workspace.store.clearance(),
	);
	workspace.store.setHoldout(9);
}

test("A24: a content check refused for minors blocks the same text at another index", async () => {
	const workspace = workspaceOf();
	const { raw, human } = LANGUAGES.zh;
	// Raw 12 has raw 11's text under another title.
	workspace.store.replaceChapters(
		"raw",
		Array.from({ length: 14 }, (_, i) =>
			chapter("raw", i + 1, `第${i + 1}章`, raw(i === 11 ? 11 : i + 1)),
		),
	);
	workspace.store.replaceChapters(
		"human",
		Array.from({ length: 10 }, (_, i) => chapter("human", i + 1, `Chapter ${i + 1}`, human(i + 1))),
	);
	workspace.store.saveAlignment(
		Array.from(
			{ length: 10 },
			(_, i): AlignmentGroup => ({
				raw: { from: i + 1, to: i + 1 },
				human: { from: i + 1, to: i + 1 },
				confidence: 1,
				method: "auto",
			}),
		),
	);
	readyToTranslate(workspace);
	const { fake, engines } = gated(
		workspace,
		responder((request) =>
			request.json === NOTES_SCHEMA && notesChapter(request) === 11 ? MINORS : null,
		),
	);

	const prepass = prepassStep(workspace, engines, 1, { from: 11, to: 12 });
	for (const job of prepass.jobs) await prepass.worker(job, signal).catch(() => undefined);
	expect(workspace.store.getNotes(12)?.contentFlags.minorsInSexualContent).toBe(true);

	const translate = translateStep(workspace, engines, workspace.store.startRun("translate"), {
		purpose: "translate",
		range: { from: 12, to: 12 },
		limit: null,
		retryFlagged: false,
		choice: workspace.config.translate,
	});
	for (const job of translate.jobs) await translate.worker(job, signal);
	const twin = raw(11)[0] ?? "";
	expect(fake.calls.filter((c) => c.purpose === "translate" && c.body.includes(twin))).toEqual([]);
	expect(workspace.store.latestTranslation(12, "translate")?.status).toBe("blocked");
});

test("A24: a flag spreads to clean copies of the text in one raise; a copy never turns clean", () => {
	const store = openStore(":memory:");
	cleanups.push(() => store.close());
	const text = (index: number, sha256: string) => ({
		...chapter("raw", index, `第${index}章`, [`text ${sha256}`]),
		sha256,
	});
	store.replaceChapters("raw", [text(1, "a"), text(2, "a"), text(3, "a"), text(4, "b")]);
	const notes = (rawIndex: number, minors: boolean) => ({
		rawIndex,
		summary: "s",
		terms: [],
		contentFlags: {
			sexualContent: "none" as const,
			minorsInSexualContent: minors,
			checkRefused: false,
		},
		model: "claude-haiku-5-5",
		generation: store.clearance(),
		promptHash: null,
	});
	store.saveNotes(notes(2, false));
	store.saveNotes(notes(4, false));
	const before = store.clearance();

	store.saveNotes(notes(1, true));
	for (const index of [1, 2, 3]) {
		expect(store.getNotes(index)?.contentFlags.minorsInSexualContent).toBe(true);
	}
	expect(store.getNotes(4)?.contentFlags.minorsInSexualContent).toBe(false);
	expect(store.clearance()).toBe(before + 1);
	expect(store.clearanceReason()).toContain("raw chapter 2");
	expect(() => store.saveNotes(notes(3, false))).toThrow(/blocked/);
});

test("A25: align --verify blocks a group refused for minors and never sends its excerpt again", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10, 4);
	const last = LANGUAGES.zh.raw(10)[0] ?? "";
	const { fake, engines } = gated(
		workspace,
		responder((request) =>
			request.json === SAME_SCHEMA && request.body.includes(last) ? MINORS : null,
		),
	);
	const verifies = () => fake.calls.filter((c) => c.json === SAME_SCHEMA && c.body.includes(last));
	// The check's jobs, one after another; the refused one blocks its group and pauses the run.
	const check = async (runId: number) => {
		align(workspace, { overrides: [] });
		const step = verifyStep(workspace, engines, runId);
		for (const job of step.jobs) await step.worker(job, signal).catch(() => undefined);
		return step;
	};
	await check(1);
	expect(verifies()).toHaveLength(1);
	expect(workspace.store.getNotes(10)?.contentFlags.minorsInSexualContent).toBe(true);

	const again = await check(2);
	expect(verifies()).toHaveLength(1);
	expect(again.skipped).toBe(1);
});

test("A25: the eval judge blocks a group refused for minors and never sends it again", async () => {
	const { ws, cleanup } = makeBook("zh", { raw: 7, human: 5, holdoutFrom: 4 });
	cleanups.push(cleanup);
	ws.store.startRun("eval");
	const primary = createFakeEngine({ id: "claude-api" });
	const step = translateStep(ws, providerOf(primary), 1, {
		purpose: "eval",
		range: null,
		limit: null,
		retryFlagged: false,
		choice: ws.config.translate,
	});
	for (const job of step.jobs) await step.worker(job, signal).catch(() => undefined);

	const four = rawChapter("zh", 4).text.trim();
	const judge = createFakeEngine({
		id: "openai-api",
		respond: (request) =>
			request.body.includes(four)
				? MINORS
				: {
						kind: "ok",
						text: JSON.stringify({ accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] }),
					},
	});
	const engines = clearanceGate(providerOf(judge), ws.store, 0);
	const report = () =>
		writeEvalReport(ws, 2, {
			choice: ws.config.translate,
			judge: { engines, choice: ws.config.fallback ?? ws.config.translate, signal },
			generation: ws.store.clearance(),
		}).catch(() => undefined);
	await report();
	expect(ws.store.getNotes(4)?.contentFlags.minorsInSexualContent).toBe(true);
	await report();
	expect(judge.calls.filter((c) => c.body.includes(four))).toHaveLength(1);
});

test("A26: a content check answered with a plain-text minors refusal is sent once and blocks the chapter", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10, 4);
	readyToTranslate(workspace);
	const { fake, engines } = gated(
		workspace,
		responder((request) =>
			request.json === NOTES_SCHEMA && notesChapter(request) === 12
				? { kind: "ok", text: PLAIN_REFUSAL }
				: null,
		),
	);
	const snapshot = await runJobs(prepassStep(workspace, engines, 1, { from: 12, to: 12 }));
	expect(fake.calls.map(notesChapter)).toEqual([12]);
	expect(snapshot).toMatchObject({ refused: 1, failed: 0 });
	expect(workspace.store.getNotes(12)?.contentFlags.minorsInSexualContent).toBe(true);
});

test("A26: learn terms answered with a plain-text minors refusal are sent once and block the group", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10);
	const isThree = (request: EngineRequest) =>
		request.json === TERMS_SCHEMA && request.body.startsWith("Source chapters 3:");
	const { fake, engines } = gated(
		workspace,
		responder((request) => (isThree(request) ? { kind: "ok", text: PLAIN_REFUSAL } : null)),
	);
	await runJobs(learnStep(workspace, engines, 1, { holdout: 0 }));
	expect(fake.calls.filter(isThree)).toHaveLength(1);
	expect(workspace.store.getNotes(3)?.contentFlags.minorsInSexualContent).toBe(true);
});

test("A27: a voices refusal for a character without lines blocks the groups that named it", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10);
	// Only group 3 names a character, and no human line mentions its rendering.
	const hidden: Term = {
		source: "秘人",
		rendering: "Nobody Seen",
		type: "character",
		gender: "male",
		aliases: [],
	};
	const { fake, engines } = gated(
		workspace,
		responder((request) => {
			if (request.json === TERMS_SCHEMA) {
				const terms = request.body.startsWith("Source chapters 3:") ? [hidden] : [];
				return { kind: "ok", text: JSON.stringify({ terms }) };
			}
			return request.json === VOICES_SCHEMA ? MINORS : null;
		}),
	);
	const voices = () => fake.calls.filter((c) => c.json === VOICES_SCHEMA);
	await runStep(learnStep(workspace, engines, 1, { holdout: 0 })).catch(() => undefined);
	expect(voices()).toHaveLength(1);
	expect(voices()[0]?.body).toContain("(no lines found)");
	expect(workspace.store.getNotes(3)?.contentFlags.minorsInSexualContent).toBe(true);
	expect(workspace.store.getNotes(4)?.contentFlags.minorsInSexualContent).toBe(false);

	const sentFirst = fake.calls.length;
	await runStep(learnStep(workspace, engines, 2, { holdout: 0 })).catch(() => undefined);
	expect(voices()).toHaveLength(1);
	for (const call of fake.calls.slice(sentFirst)) expect(call.body).not.toContain(hidden.source);
});

test("A30: a style refusal flags every sampled chapter or none, even when a write fails", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10);
	// Six samples spread over ten 1:1 groups: raw 1, 3, 5, 6, 8 and 10. The write of raw 3's flag fails.
	const sampled = [1, 3, 5, 6, 8, 10];
	const side = new Database(workspace.paths.database);
	cleanups.unshift(() => side.close());
	side.run(
		`CREATE TRIGGER fail_three BEFORE INSERT ON chapter_notes
		 WHEN NEW.raw_idx = 3 AND json_extract(NEW.flags_json, '$.minorsInSexualContent')
		 BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
	);
	const { fake, engines } = gated(
		workspace,
		responder((request) => (request.json === STYLE_SCHEMA ? MINORS : null)),
	);
	const before = workspace.store.clearance();
	await expect(runStep(learnStep(workspace, engines, 1, { holdout: 0 }))).rejects.toThrow();
	const style = fake.calls.find((c) => c.json === STYLE_SCHEMA)?.body ?? "";
	expect([...style.matchAll(/^## Chapter (\d+)$/gmu)].map((m) => Number(m[1]))).toEqual(sampled);
	const flagged = sampled.filter(
		(i) => workspace.store.getNotes(i)?.contentFlags.minorsInSexualContent,
	);
	expect(flagged).toEqual([]);
	expect(workspace.store.clearance()).toBe(before);

	side.run("DROP TRIGGER fail_three");
	await runStep(learnStep(workspace, engines, 2, { holdout: 0 })).catch(() => undefined);
	for (const index of sampled) {
		expect(workspace.store.getNotes(index)?.contentFlags.minorsInSexualContent).toBe(true);
	}
	expect(workspace.store.clearance()).toBe(before + 1);
});

test("the gate never sends a request refused for minors again, under the same stamp", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10, 4);
	const { fake, engines } = gated(workspace, () => MINORS);
	const availability = engines("claude-api");
	if (availability.kind !== "ready") throw new Error(availability.reason);
	const request: EngineRequest = {
		purpose: "prepass",
		...workspace.config.cheap,
		prefix: "p",
		body: "Chapter 12: unchecked",
		json: NOTES_SCHEMA,
		maxOutputTokens: 100,
		cacheTtl: "short",
		generation: workspace.store.clearance(),
		subjects: [{ from: 12, to: 12 }],
	};
	expect(await availability.engine.complete(request, signal)).toMatchObject({ kind: "refusal" });
	// Raw 12 had no notes, so nothing derived from it and the generation stays.
	expect(workspace.store.clearance()).toBe(request.generation);
	await expect(availability.engine.complete(request, signal)).rejects.toMatchObject({
		kind: "clearance-changed",
		message: expect.stringContaining("never sent again"),
	});
	// Nor is any other request that carries raw 12, now flagged.
	await expect(
		availability.engine.complete({ ...request, body: "Chapter 12: again" }, signal),
	).rejects.toMatchObject({
		kind: "clearance-changed",
		message: expect.stringContaining("blocked"),
	});
	expect(fake.calls).toHaveLength(1);
});

// Round 5 verification: the same rule on the paths the first fixes missed.

test("a refusal whose record fails to save pauses the run, so its prompt is not resent", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10);
	const side = new Database(workspace.paths.database);
	cleanups.unshift(() => side.close());
	side.run(
		`CREATE TRIGGER fail_three BEFORE INSERT ON chapter_notes
		 WHEN NEW.raw_idx = 3 AND json_extract(NEW.flags_json, '$.minorsInSexualContent')
		 BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
	);
	const isThree = (request: EngineRequest) =>
		request.json === TERMS_SCHEMA && request.body.startsWith("Source chapters 3:");
	const { fake, engines } = gated(
		workspace,
		responder((request) => (isThree(request) ? MINORS : null)),
	);
	const snapshot = await runJobs(learnStep(workspace, engines, 1, { holdout: 0 }));
	expect(fake.calls.filter(isThree)).toHaveLength(1);
	// The job was put back for a paused run, not failed and retried.
	expect(snapshot).toMatchObject({ failed: 0 });
});

test("a voices prompt refused for minors is never resent on another choice, and says what to change", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10);
	// A character only the owner wrote: no group observed it and no human line names it.
	const manual = {
		source: "秘人",
		rendering: "Nobody Seen",
		type: "character" as const,
		gender: "male" as const,
		aliases: [],
		status: "locked" as const,
		origin: "manual" as const,
		acceptedRenderings: [],
		reading: null,
		allowShort: false,
		chapterCount: 0,
		firstSeen: 0,
		note: null,
	};
	workspace.saveLearned(
		{ glossary: { version: 1, sourceLang: "zh", entries: [manual] } },
		workspace.store.clearance(),
	);
	const { fake, engines } = gated(
		workspace,
		responder((request) => {
			if (request.json === TERMS_SCHEMA) return { kind: "ok", text: '{"terms":[]}' };
			return request.json === VOICES_SCHEMA ? MINORS : null;
		}),
	);
	const voices = () => fake.calls.filter((c) => c.json === VOICES_SCHEMA);
	const learn = (runId: number) =>
		runStep(learnStep(workspace, engines, runId, { holdout: 0 })).then(
			() => "finished",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
	expect(await learn(1)).toContain("manual glossary");
	expect(voices()).toHaveLength(1);

	workspace.saveConfig({
		...workspace.config,
		translate: { ...workspace.config.translate, effort: "high" },
	});
	expect(await learn(2)).toContain("manual glossary");
	expect(voices()).toHaveLength(1);
});

test("a JSON reply that names minors but is not the schema's object blocks the chapter", async () => {
	const workspace = workspaceOf();
	oneToOneBook(workspace, 10, 4);
	readyToTranslate(workspace);
	const { fake, engines } = gated(
		workspace,
		responder((request) =>
			request.json === NOTES_SCHEMA && notesChapter(request) === 12
				? { kind: "ok", text: JSON.stringify({ error: PLAIN_REFUSAL }) }
				: null,
		),
	);
	const snapshot = await runJobs(prepassStep(workspace, engines, 1, { from: 12, to: 12 }));
	expect(fake.calls.map(notesChapter)).toEqual([12]);
	expect(snapshot).toMatchObject({ refused: 1, failed: 0 });
	expect(workspace.store.getNotes(12)?.contentFlags.minorsInSexualContent).toBe(true);
});

test("a copy blocked while its own content check waits is never sent", async () => {
	const workspace = workspaceOf();
	const { raw, human } = LANGUAGES.zh;
	// Raw 12 has raw 11's text; neither is checked yet.
	workspace.store.replaceChapters(
		"raw",
		Array.from({ length: 14 }, (_, i) =>
			chapter("raw", i + 1, `第${i + 1}章`, raw(i === 11 ? 11 : i + 1)),
		),
	);
	workspace.store.replaceChapters(
		"human",
		Array.from({ length: 10 }, (_, i) => chapter("human", i + 1, `Chapter ${i + 1}`, human(i + 1))),
	);
	readyToTranslate(workspace);
	const { fake, engines } = gated(
		workspace,
		responder((request) =>
			request.json === NOTES_SCHEMA && notesChapter(request) === 11 ? MINORS : null,
		),
	);
	const snapshot = await runJobs(prepassStep(workspace, engines, 1, { from: 11, to: 12 }));
	expect(fake.calls.map(notesChapter)).toEqual([11]);
	expect(snapshot).toMatchObject({ refused: 1, blocked: 1, failed: 0 });
});

test("a reply cut off at the token limit is no refusal, even when it mentions children", () => {
	const request: EngineRequest = {
		purpose: "learn",
		model: "claude-haiku-5-5",
		effort: "low",
		thinking: "off",
		prefix: "p",
		body: "b",
		json: TERMS_SCHEMA,
		maxOutputTokens: 100,
		cacheTtl: "short",
		generation: 1,
		subjects: [{ from: 3, to: 3 }],
	};
	const billed = {
		engine: "claude-api" as const,
		model: "claude-haiku-5-5" as const,
		usage: ZERO_USAGE,
		costUsd: 0,
		costIsEstimate: false,
	};
	const cut = '{"terms":[{"source":"王明","rendering":"Child of Heaven"';
	expect(refusesForMinors(request, { ...billed, kind: "truncated", text: cut })).toBe(false);
	const valid = JSON.stringify({ terms: [{ source: "童", rendering: "Child" }] });
	expect(refusesForMinors(request, { ...billed, kind: "ok", text: valid })).toBe(false);
	expect(
		refusesForMinors(request, { ...billed, kind: "ok", text: JSON.stringify(PLAIN_REFUSAL) }),
	).toBe(true);
});

test("a reimport never turns a text's minors record into a refused check", () => {
	const store = openStore(":memory:");
	cleanups.push(() => store.close());
	const text = (index: number, sha256: string) => ({
		...chapter("raw", index, `第${index}章`, [`text ${sha256}`]),
		sha256,
	});
	store.replaceChapters("raw", [text(1, "x"), text(2, "a"), text(3, "a")]);
	store.saveNotes({
		rawIndex: 2,
		summary: "",
		terms: [],
		contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: true },
		model: "claude-haiku-5-5",
		generation: store.clearance(),
		promptHash: null,
	});
	store.blockForMinors([{ from: 2, to: 2 }], "refused", "claude-haiku-5-5");
	// Raw 3 changes text; a new raw 4 brings back the text raw 2 has.
	store.replaceChapters("raw", [text(1, "x"), text(2, "a"), text(3, "c")]);
	store.replaceChapters("raw", [text(1, "x"), text(2, "a"), text(3, "c"), text(4, "a")]);
	expect(store.getNotes(4)?.contentFlags.minorsInSexualContent).toBe(true);
});
