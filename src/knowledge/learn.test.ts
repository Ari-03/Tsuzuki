import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Workspace } from "../core/store.ts";
import type { SourceLang } from "../core/types.ts";
import { EngineError, type EngineRequest } from "../engines/engine.ts";
import type { FakeReply } from "../engines/fake.ts";
import {
	holdoutStart,
	learnStep,
	NOTES_SCHEMA,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	termsKey,
	VOICES_SCHEMA,
} from "./index.ts";
import { fakeProvider, LANGUAGES, oneToOneBook, runStep, tempWorkspace } from "./test-books.ts";

const CHAPTERS = 10;
const HOLDOUT = 2;

let cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups) cleanup();
	cleanups = [];
});

function book(lang: SourceLang): Workspace {
	const { workspace, cleanup } = tempWorkspace(lang);
	cleanups.push(cleanup);
	oneToOneBook(workspace, CHAPTERS);
	return workspace;
}

type StyleExamples = { rawIndex: number; source: string; translation: string }[];

// The raw chapter a content-check request is for, read from its body ("Chapter 3: …").
const notesChapter = (request: EngineRequest) => Number(/^Chapter (\d+):/.exec(request.body)?.[1]);

// Scripted replies: clean notes (minors flagged for the chapters in `flagged`), the language's
// terms, a style guide with the given examples, and a voice per character asked for.
function responder(lang: SourceLang, examples: StyleExamples, flagged: number[] = []) {
	return (request: EngineRequest): FakeReply => {
		if (request.json === NOTES_SCHEMA) {
			const minors = flagged.includes(notesChapter(request));
			return {
				kind: "ok",
				text: JSON.stringify({
					summary: "Notes.",
					terms: [],
					contentFlags: {
						sexualContent: minors ? "explicit" : "none",
						minorsInSexualContent: minors,
					},
				}),
			};
		}
		if (request.json === TERMS_SCHEMA) {
			return { kind: "ok", text: JSON.stringify({ terms: LANGUAGES[lang].terms }) };
		}
		if (request.json === STYLE_SCHEMA) {
			return {
				kind: "ok",
				text: JSON.stringify({ styleGuide: "# Style\n\nPlain and direct.", examples }),
			};
		}
		if (request.json === VOICES_SCHEMA) {
			const sources = [...request.body.matchAll(/^## (\S+) →/gmu)].map((m) => m[1]);
			const voices = sources.map((source) => ({
				source,
				name: "Someone",
				voice: "Short and blunt.",
			}));
			return { kind: "ok", text: JSON.stringify({ voices }) };
		}
		throw new Error(`unexpected request ${request.purpose}`);
	};
}

const verbatimExamples = (lang: SourceLang): StyleExamples => {
	const { raw, human } = LANGUAGES[lang];
	return [
		{ rawIndex: 1, source: raw(1)[1] ?? "", translation: human(1)[1] ?? "" },
		{ rawIndex: 8, source: raw(8)[2] ?? "", translation: human(8)[2] ?? "" },
	];
};

describe("holdoutStart", () => {
	const group = (n: number) => ({
		raw: { from: n, to: n },
		human: { from: n, to: n },
		confidence: 1,
		method: "auto" as const,
	});
	const groups = [group(1), group(2), { ...group(3), raw: null }, group(4), group(5)];

	test("first raw index of the last paired groups", () => {
		expect(holdoutStart(groups, 2)).toBe(4);
		expect(holdoutStart(groups, 3)).toBe(2);
	});

	test("null for no holdout or too few groups", () => {
		expect(holdoutStart(groups, 0)).toBeNull();
		expect(holdoutStart(groups, 4)).toBeNull();
	});
});

describe("learnStep", () => {
	for (const lang of ["zh", "ko", "ja"] as const) {
		test(`${lang}: learns everything and never sends the holdout`, async () => {
			const workspace = book(lang);
			const { fake, engines } = fakeProvider({ respond: responder(lang, verbatimExamples(lang)) });
			const runId = workspace.store.startRun("learn");
			const step = learnStep(workspace, engines, runId, { holdout: HOLDOUT });

			expect(step.jobs).toHaveLength(CHAPTERS - HOLDOUT);
			for (const job of step.jobs) expect(job.estimateUsd).toBeGreaterThan(0);
			await runStep(step);
			expect(workspace.store.getMeta("holdout_raw_from")).toBe("9");

			expect(existsSync(workspace.paths.glossary)).toBe(true);
			const learned = workspace.loadLearned();
			if (!learned) throw new Error("nothing learned");
			const [characterTerm, placeTerm] = LANGUAGES[lang].terms;
			expect(learned.glossary.entries.map((e) => [e.rendering, e.status, e.chapterCount])).toEqual(
				expect.arrayContaining([
					[characterTerm?.rendering, "locked", 8],
					[placeTerm?.rendering, "locked", 8],
				]),
			);
			expect(learned.styleGuide.length).toBeGreaterThan(0);
			expect(learned.examples).toHaveLength(2);
			for (const example of learned.examples) {
				expect(workspace.store.getChapter("raw", example.rawIndex)?.text).toContain(example.source);
				expect(workspace.store.getChapter("human", example.rawIndex)?.text).toContain(
					example.translation,
				);
			}
			expect(learned.voices.map((v) => v.name)).toEqual(["Someone"]);
			const raw1 = workspace.store.getChapter("raw", 1)?.text.length ?? 1;
			const human1 = workspace.store.getChapter("human", 1)?.text.length ?? 0;
			expect(learned.lengthRatio).toBeCloseTo(human1 / raw1, 1);

			// Calls: a content check and a terms call per training group, the style guide and the voices.
			expect(fake.calls).toHaveLength(2 * (CHAPTERS - HOLDOUT) + 2);
			for (const n of [9, 10]) {
				const unique = [LANGUAGES[lang].raw(n)[0] ?? "", LANGUAGES[lang].human(n)[0] ?? ""];
				for (const call of fake.calls) {
					for (const text of unique) expect(`${call.prefix}\n${call.body}`).not.toContain(text);
				}
			}
			// Term calls on the cheap model, style and voices on the translate model.
			const spend = workspace.store.spendByPurpose().map((r) => [r.purpose, r.model, r.calls]);
			expect(spend).toEqual(
				expect.arrayContaining([
					["learn", workspace.config.cheap.model, CHAPTERS - HOLDOUT],
					["prepass", workspace.config.cheap.model, CHAPTERS - HOLDOUT],
					["learn", workspace.config.translate.model, 2],
				]),
			);
		});
	}

	test("a second build after a partial run omits the groups already stored", async () => {
		const workspace = book("zh");
		const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const runId = workspace.store.startRun("learn");
		const first = learnStep(workspace, engines, runId, { holdout: HOLDOUT });
		const signal = new AbortController().signal;
		for (const job of first.jobs.slice(0, 3)) await first.worker(job, signal);
		expect(workspace.store.getMeta(termsKey(1))).not.toBeNull();

		const second = learnStep(workspace, engines, runId, { holdout: HOLDOUT });
		const done = first.jobs.slice(0, 3).map((j) => j.id);
		expect(second.jobs).toHaveLength(CHAPTERS - HOLDOUT - 3);
		for (const job of second.jobs) expect(done).not.toContain(job.id);
	});

	test("a larger holdout rebuilds human entries without the chapters now held out", async () => {
		const workspace = book("zh");
		const { terms } = LANGUAGES.zh;
		const late = { ...terms[0], source: "李华", rendering: "Li Hua", aliases: [] };
		const base = responder("zh", verbatimExamples("zh"));
		// Chapters 7 and 8 also name a character no other chapter has.
		const { engines } = fakeProvider({
			respond: (request) =>
				request.json === TERMS_SCHEMA && /第[78]天/.test(request.body)
					? { kind: "ok", text: JSON.stringify({ terms: [...terms, late] }) }
					: base(request),
		});
		const learn = (holdout: number) =>
			runStep(learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout }));
		await learn(HOLDOUT);
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.source)).toContain("李华");
		await learn(HOLDOUT + 2);
		expect(workspace.store.getMeta("holdout_raw_from")).toBe("7");
		const entries = workspace.loadLearned()?.glossary.entries ?? [];
		expect(entries.map((e) => e.source)).not.toContain("李华");
		expect(entries.find((e) => e.source === terms[0]?.source)?.chapterCount).toBe(6);
	});

	test("a resumed finish reuses the style reply it already paid for", async () => {
		const workspace = book("zh");
		const base = responder("zh", verbatimExamples("zh"));
		const credit = new EngineError("credit-exhausted", "Your credit balance is too low", {
			engine: "claude-api",
		});
		const { fake, engines } = fakeProvider({
			respond: (request) =>
				request.json === VOICES_SCHEMA ? { kind: "error", error: credit } : base(request),
		});
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		await expect(runStep(step)).rejects.toMatchObject({ kind: "credit-exhausted" });
		const again = fakeProvider({ respond: base });
		await runStep(
			learnStep(workspace, again.engines, workspace.store.startRun("learn"), { holdout: HOLDOUT }),
		);
		expect(fake.calls.filter((c) => c.json === STYLE_SCHEMA)).toHaveLength(1);
		expect(again.fake.calls.map((c) => c.json)).toEqual([VOICES_SCHEMA]);
		expect(workspace.loadLearned()?.styleGuide).toContain("Plain and direct.");
	});

	test("a changed translate effort asks for the style guide and voices again", async () => {
		const workspace = book("zh");
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const learn = (ws: Workspace) =>
			runStep(learnStep(ws, engines, ws.store.startRun("learn"), { holdout: HOLDOUT }));
		await learn(workspace);
		const { translate } = workspace.config;
		const effort = translate.effort === "max" ? "low" : "max";
		await learn({
			...workspace,
			config: { ...workspace.config, translate: { ...translate, effort } },
		});
		const asked = fake.calls.filter((c) => c.json === STYLE_SCHEMA || c.json === VOICES_SCHEMA);
		expect(asked.map((c) => c.effort)).toEqual([
			translate.effort,
			translate.effort,
			effort,
			effort,
		]);
	});

	test("an example that is not a verbatim substring is replaced by the fallback passage", async () => {
		const workspace = book("ko");
		const { raw, human } = LANGUAGES.ko;
		const { engines } = fakeProvider({
			respond: responder("ko", [
				{ rawIndex: 1, source: "본문에 없는 문장", translation: "Not in the text." },
				{ rawIndex: 8, source: raw(8)[1] ?? "", translation: "Paraphrased, not verbatim." },
			]),
		});
		await runStep(
			learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: HOLDOUT }),
		);
		expect(workspace.loadLearned()?.examples).toEqual([
			{
				rawIndex: 1,
				raw: { from: 1, to: 1 },
				source: raw(1).join("\n\n"),
				translation: human(1).join("\n\n"),
			},
			{
				rawIndex: 8,
				raw: { from: 8, to: 8 },
				source: raw(8).join("\n\n"),
				translation: human(8).join("\n\n"),
			},
		]);
	});

	test("an example from a multi-chapter group records every raw chapter of the group", async () => {
		const workspace = book("zh");
		// Pairs of chapters: raw 1–2 = human 1–2, raw 3–4 = human 3–4, …
		workspace.store.saveAlignment(
			Array.from({ length: CHAPTERS / 2 }, (_, i) => ({
				raw: { from: 2 * i + 1, to: 2 * i + 2 },
				human: { from: 2 * i + 1, to: 2 * i + 2 },
				confidence: 0.9,
				method: "auto" as const,
			})),
		);
		const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await runStep(learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 }));
		const examples = workspace.loadLearned()?.examples ?? [];
		expect(examples.length).toBeGreaterThan(0);
		expect(examples[0]).toMatchObject({ rawIndex: 1, raw: { from: 1, to: 2 } });
		for (const example of examples) {
			expect(example.raw).toEqual({ from: example.rawIndex, to: example.rawIndex + 1 });
		}
	});

	test("a worker propagates credit-exhausted and saves nothing", async () => {
		const workspace = book("ja");
		const { engines } = fakeProvider({
			respond: (): FakeReply => ({
				kind: "error",
				error: new EngineError("credit-exhausted", "Your credit balance is too low", {
					engine: "claude-api",
				}),
			}),
		});
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		const [job] = step.jobs;
		if (!job) throw new Error("no jobs");
		await expect(step.worker(job, new AbortController().signal)).rejects.toMatchObject({
			kind: "credit-exhausted",
		});
		expect(workspace.store.getMeta(termsKey(1))).toBeNull();
		expect(workspace.store.totalSpendUsd()).toBe(0);
	});

	test("building with an unavailable engine throws the reason", () => {
		const workspace = book("zh");
		const engines = () =>
			({ kind: "unavailable", id: "claude-api", reason: "no credentials found" }) as const;
		expect(() => learnStep(workspace, engines, 1, { holdout: HOLDOUT })).toThrow(
			/no credentials found/,
		);
	});

	test("a holdout that leaves nothing to learn from throws", () => {
		const workspace = book("zh");
		const { engines } = fakeProvider();
		expect(() => learnStep(workspace, engines, 1, { holdout: CHAPTERS })).toThrow(
			/nothing to learn/,
		);
	});

	test("every terms and style request comes after a content check of each chapter in it", async () => {
		const workspace = book("zh");
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await runStep(
			learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: HOLDOUT }),
		);
		const chaptersIn = (request: EngineRequest): number[] => {
			if (request.json === TERMS_SCHEMA) {
				const [, from = "0", to = from] =
					/^Source chapters (\d+)(?:–(\d+))?:/m.exec(request.body) ?? [];
				return Array.from({ length: Number(to) - Number(from) + 1 }, (_, i) => Number(from) + i);
			}
			return [...request.body.matchAll(/^## Chapter (\d+)$/gm)].map((m) => Number(m[1]));
		};
		const sent = fake.calls.filter((c) => c.json === TERMS_SCHEMA || c.json === STYLE_SCHEMA);
		expect(sent.some((c) => c.json === STYLE_SCHEMA)).toBe(true);
		for (const request of sent) {
			const at = fake.calls.indexOf(request);
			const checked = fake.calls
				.slice(0, at)
				.filter((c) => c.json === NOTES_SCHEMA)
				.map(notesChapter);
			const chapters = chaptersIn(request);
			expect(chapters.length).toBeGreaterThan(0);
			for (const n of chapters) expect(checked).toContain(n);
		}
	});

	test("a training chapter the check flags is in no request but its own check", async () => {
		const workspace = book("zh");
		const { raw, human } = LANGUAGES.zh;
		// The style reply proposes a verbatim example from the flagged chapter.
		const examples = [
			...verbatimExamples("zh"),
			{ rawIndex: 3, source: raw(3)[0] ?? "", translation: human(3)[0] ?? "" },
		];
		const { fake, engines } = fakeProvider({ respond: responder("zh", examples, [3]) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		await runStep(step);
		expect(step.skipped).toBe(1);
		const [rawOpening = "-", humanOpening = "-"] = [raw(3)[0], human(3)[0]];
		const carrying = fake.calls.filter(
			(c) =>
				`${c.prefix}\n${c.body}`.includes(rawOpening) ||
				`${c.prefix}\n${c.body}`.includes(humanOpening),
		);
		expect(carrying).toHaveLength(1);
		expect(carrying[0]?.json).toBe(NOTES_SCHEMA);
		expect(carrying[0]?.body).not.toContain(humanOpening);
		expect(fake.calls.filter((c) => c.json === VOICES_SCHEMA)).toHaveLength(1);
		const learned = workspace.loadLearned();
		expect(learned?.examples.map((e) => e.rawIndex)).not.toContain(3);
		expect(JSON.stringify(learned?.examples)).not.toContain(rawOpening);
	});

	test("a group flagged for minors after the step is built is never sent and is counted", async () => {
		const workspace = book("zh");
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		expect(step.jobs).toHaveLength(CHAPTERS);
		// A concurrent translate flags raw 3 once the jobs are listed, before its check ran.
		workspace.store.saveNotes({
			rawIndex: 3,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
			model: "claude-haiku-5-5",
			basis: [],
		});
		await runStep(step);
		expect(step.skipped).toBe(1);
		const [rawOpening, humanOpening] = [LANGUAGES.zh.raw(3)[0], LANGUAGES.zh.human(3)[0]];
		for (const call of fake.calls) {
			expect(call.body).not.toContain(rawOpening);
			expect(call.body).not.toContain(humanOpening);
		}
	});

	test("a group whose raw chapter is flagged for minors is never sent and is counted", async () => {
		const workspace = book("zh");
		workspace.store.saveNotes({
			rawIndex: 3,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
			model: "claude-haiku-5-5",
			basis: [],
		});
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		// Its terms are missing, so it is a job; the job marks it blocked without a call.
		expect(step.jobs).toHaveLength(CHAPTERS);
		await runStep(step);
		expect(step.skipped).toBe(1);
		const [rawOpening, humanOpening] = [LANGUAGES.zh.raw(3)[0], LANGUAGES.zh.human(3)[0]];
		for (const call of fake.calls) {
			expect(call.body).not.toContain(rawOpening);
			expect(call.body).not.toContain(humanOpening);
		}
	});

	test("a prepass character seen only in a chapter flagged since reaches no request", async () => {
		const { workspace, cleanup } = tempWorkspace("zh");
		cleanups.push(cleanup);
		oneToOneBook(workspace, CHAPTERS, 1);
		const flagged = CHAPTERS + 1;
		// A prepass merged raw 11's character while it was clean; raw 11 was flagged since.
		workspace.saveLearned({
			glossary: {
				version: 1,
				sourceLang: "zh",
				entries: [
					{
						source: "玄冰剑",
						rendering: "Frost Sword",
						type: "character",
						gender: "male",
						aliases: [],
						status: "provisional",
						origin: "prepass",
						acceptedRenderings: [],
						reading: null,
						allowShort: false,
						chapterCount: 1,
						firstSeen: flagged,
						note: null,
						basis: [],
					},
				],
			},
		});
		workspace.store.saveNotes({
			rawIndex: flagged,
			summary: "",
			terms: [
				{
					source: "玄冰剑",
					rendering: "Frost Sword",
					type: "character",
					gender: "male",
					aliases: [],
				},
			],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
			model: "claude-haiku-5-5",
			basis: [],
		});
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await runStep(learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 }));
		expect(fake.calls.filter((c) => c.json === VOICES_SCHEMA)).toHaveLength(1);
		for (const call of fake.calls) {
			expect(`${call.prefix}\n${call.body}`).not.toContain("玄冰剑");
			expect(`${call.prefix}\n${call.body}`).not.toContain("Frost Sword");
		}
		expect(workspace.loadLearned()?.voices.map((v) => v.source)).not.toContain("玄冰剑");
	});
});

test("a clean training alias of a prepass entry flagged since is not promoted into it", async () => {
	const { workspace, cleanup } = tempWorkspace("zh");
	cleanups.push(cleanup);
	oneToOneBook(workspace, CHAPTERS, 1);
	const flagged = CHAPTERS + 1;
	// Raw 11 alone named 独有名字 with alias 竹林 while it was clean; raw 11 was flagged since.
	const blocked = {
		source: "独有名字",
		rendering: "Unique Name",
		type: "character" as const,
		gender: "male" as const,
		aliases: ["竹林"],
	};
	workspace.saveLearned({
		glossary: {
			version: 1,
			sourceLang: "zh",
			entries: [
				{
					...blocked,
					status: "provisional",
					origin: "prepass",
					acceptedRenderings: [],
					reading: null,
					allowShort: false,
					chapterCount: 1,
					firstSeen: flagged,
					note: null,
					basis: [],
				},
			],
		},
	});
	workspace.store.saveNotes({
		rawIndex: flagged,
		summary: "",
		terms: [blocked],
		contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
		model: "claude-haiku-5-5",
		basis: [],
	});
	// Every clean training chapter reports 竹林 as a character of its own.
	const clean = { ...blocked, source: "竹林", rendering: "CleanName", aliases: [] };
	const scripted = responder("zh", verbatimExamples("zh"));
	const { fake, engines } = fakeProvider({
		respond: (request) =>
			request.json === TERMS_SCHEMA
				? { kind: "ok", text: JSON.stringify({ terms: [...LANGUAGES.zh.terms, clean] }) }
				: scripted(request),
	});
	await runStep(learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 }));
	const voicesCall = fake.calls.find((c) => c.json === VOICES_SCHEMA);
	expect(voicesCall?.body).toContain("## 竹林 → CleanName");
	for (const call of fake.calls) {
		expect(`${call.prefix}\n${call.body}`).not.toContain(blocked.source);
		expect(`${call.prefix}\n${call.body}`).not.toContain(blocked.rendering);
	}
	const entries = workspace.loadLearned()?.glossary.entries ?? [];
	expect(entries.map((e) => e.source)).not.toContain(blocked.source);
	expect(entries.find((e) => e.source === "竹林")).toMatchObject({
		rendering: "CleanName",
		origin: "human",
	});
});
