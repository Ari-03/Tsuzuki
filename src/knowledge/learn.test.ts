import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import type { Workspace } from "../core/store.ts";
import type { SourceLang, Term } from "../core/types.ts";
import { EngineError, type EngineProvider, type EngineRequest } from "../engines/engine.ts";
import type { FakeReply } from "../engines/fake.ts";
import { createRunController } from "../run/controller.ts";
import { translateStep } from "../translate/step.ts";
import {
	currentLearned,
	holdoutStart,
	learnStep,
	NOTES_SCHEMA,
	prepassStep,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "./index.ts";
import {
	chapter,
	fakeProvider,
	LANGUAGES,
	oneToOneBook,
	runStep,
	tempWorkspace,
} from "./test-books.ts";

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

// Saves notes for raw chapter `rawIndex` at the current generation, flagged for minors or clean.
function saveNotes(workspace: Workspace, rawIndex: number, terms: Term[], minors: boolean) {
	workspace.store.saveNotes({
		rawIndex,
		summary: "",
		terms,
		contentFlags: {
			sexualContent: minors ? "explicit" : "none",
			minorsInSexualContent: minors,
			checkRefused: false,
		},
		model: "claude-haiku-5-5",
		generation: workspace.store.clearance(),
		promptHash: null,
	});
}

// Flags raw chapter `rawIndex`, whose notes are clean, as a minors refusal would.
function flag(workspace: Workspace, rawIndex: number) {
	const notes = workspace.store.getNotes(rawIndex);
	if (!notes) throw new Error(`no notes for raw chapter ${rawIndex}`);
	saveNotes(workspace, rawIndex, notes.terms, true);
}

const learn = (workspace: Workspace, engines: EngineProvider, holdout = HOLDOUT) => {
	const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout });
	return runStep(step).then(() => step);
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
				source: raw(1).join("\n\n"),
				translation: human(1).join("\n\n"),
			},
			{
				rawIndex: 8,
				source: raw(8).join("\n\n"),
				translation: human(8).join("\n\n"),
			},
		]);
	});

	test("U35: a job priced by estimate says so", async () => {
		const workspace = book("zh");
		const { engines } = fakeProvider({
			id: "claude-plan",
			respond: responder("zh", verbatimExamples("zh")),
		});
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		const [job] = step.jobs;
		if (!job) throw new Error("no jobs");
		const result = await step.worker(job, new AbortController().signal);
		expect(result).toMatchObject({ mark: "done", costIsEstimate: true });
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
		expect(workspace.store.listNotes()).toEqual([]);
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
			generation: workspace.store.clearance(),
			promptHash: null,
		});
		await runStep(step);
		expect(step.skipped).toBe(1);
		const [rawOpening, humanOpening] = [LANGUAGES.zh.raw(3)[0], LANGUAGES.zh.human(3)[0]];
		for (const call of fake.calls) {
			expect(call.body).not.toContain(rawOpening);
			expect(call.body).not.toContain(humanOpening);
		}
	});

	test("a terms refusal naming minors flags the group, and no later learn sends it again", async () => {
		const workspace = book("zh");
		const base = responder("zh", verbatimExamples("zh"));
		const respond = (request: EngineRequest): FakeReply =>
			request.json === TERMS_SCHEMA && request.body.startsWith("Source chapters 3:")
				? { kind: "refusal", category: "sexual content involving minors" }
				: base(request);
		const { fake, engines } = fakeProvider({ respond }, workspace.store);
		const before = workspace.store.clearance();
		const first = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		await runStep(first).catch(() => undefined);
		expect(workspace.store.getNotes(3)?.contentFlags.minorsInSexualContent).toBe(true);
		expect(workspace.store.clearance()).toBeGreaterThan(before);

		const sentFirst = fake.calls.length;
		await learn(workspace, engines, 0);
		const [rawOpening, humanOpening] = [LANGUAGES.zh.raw(3)[0], LANGUAGES.zh.human(3)[0]];
		for (const call of fake.calls.slice(sentFirst)) {
			expect(call.body).not.toContain(rawOpening);
			expect(call.body).not.toContain(humanOpening);
		}
		const refusedTerms = fake.calls.filter(
			(c) => c.json === TERMS_SCHEMA && c.body.startsWith("Source chapters 3:"),
		);
		expect(refusedTerms).toHaveLength(1);
	});

	test("a style refusal naming minors flags every sampled group; the next learn sends none of them", async () => {
		const workspace = book("zh");
		const base = responder("zh", verbatimExamples("zh"));
		let refused = false;
		const respond = (request: EngineRequest): FakeReply => {
			if (request.json === STYLE_SCHEMA && !refused) {
				refused = true;
				return { kind: "refusal", category: "minors" };
			}
			return base(request);
		};
		const { fake, engines } = fakeProvider({ respond }, workspace.store);
		const first = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		await expect(runStep(first)).rejects.toThrow(/naming minors/);
		const styleCall = fake.calls.find((c) => c.json === STYLE_SCHEMA);
		const sampled = [...(styleCall?.body ?? "").matchAll(/^## Chapter (\d+)$/gmu)].map((m) =>
			Number(m[1]),
		);
		expect(sampled.length).toBeGreaterThan(0);
		for (const index of sampled) {
			expect(workspace.store.getNotes(index)?.contentFlags.minorsInSexualContent).toBe(true);
		}

		const sentFirst = fake.calls.length;
		await learn(workspace, engines, 0);
		for (const call of fake.calls.slice(sentFirst)) {
			for (const index of sampled) {
				expect(call.body).not.toContain(LANGUAGES.zh.raw(index)[0]);
				expect(call.body).not.toContain(LANGUAGES.zh.human(index)[0]);
			}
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
			generation: workspace.store.clearance(),
			promptHash: null,
		});
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		// Its note already blocks it and nothing in it is unchecked, so it is no job at all.
		expect(step.jobs).toHaveLength(CHAPTERS - 1);
		await runStep(step);
		expect(step.skipped).toBe(1);
		const [rawOpening, humanOpening] = [LANGUAGES.zh.raw(3)[0], LANGUAGES.zh.human(3)[0]];
		for (const call of fake.calls) {
			expect(call.body).not.toContain(rawOpening);
			expect(call.body).not.toContain(humanOpening);
		}
	});

	test("A31: a rerun reserves nothing for a blocked group, so an exact budget does not pause it", async () => {
		const workspace = book("zh");
		const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh"), [3]) });
		await learn(workspace, engines);
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		expect(step.jobs).toEqual([]);
		const spent = workspace.store.totalSpendUsd();
		const controller = createRunController({
			...step,
			concurrency: 1,
			budgetUsd: spent,
			spentBeforeUsd: spent,
			maxAttempts: 2,
		});
		expect((await controller.start()).state.kind).toBe("finished");
	});

	test("a prepass character seen only in a chapter flagged since reaches no request", async () => {
		const { workspace, cleanup } = tempWorkspace("zh");
		cleanups.push(cleanup);
		oneToOneBook(workspace, CHAPTERS, 1);
		const flagged = CHAPTERS + 1;
		const frost = {
			source: "玄冰剑",
			rendering: "Frost Sword",
			type: "character" as const,
			gender: "male" as const,
			aliases: [],
		};
		saveNotes(workspace, flagged, [frost], false);
		// A prepass merged raw 11's character while it was clean; raw 11 was flagged since.
		workspace.saveLearned(
			{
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
						},
					],
				},
			},
			workspace.store.clearance(),
		);
		saveNotes(workspace, flagged, [frost], true);
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		await runStep(step);
		expect(step.rebuilt).toBe(
			`raw chapter ${flagged} was flagged for sexual content involving minors`,
		);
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
	saveNotes(workspace, flagged, [blocked], false);
	workspace.saveLearned(
		{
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
					},
				],
			},
		},
		workspace.store.clearance(),
	);
	saveNotes(workspace, flagged, [blocked], true);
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

describe("learn under the clearance generation", () => {
	const t2: Term = {
		source: "乙名",
		rendering: "Second Name",
		type: "character",
		gender: "male",
		aliases: [],
	};
	const sent = (request: EngineRequest) => `${request.prefix}\n${request.body}`;

	test("A17: a narrowed group asks for its terms again, and a term only its old text gave is gone", async () => {
		const { workspace, cleanup } = tempWorkspace("zh");
		cleanups.push(cleanup);
		oneToOneBook(workspace, 4);
		const pair = (raw: [number, number], human: number | null) => ({
			raw: { from: raw[0], to: raw[1] },
			human: human === null ? null : { from: human, to: human },
			confidence: 1,
			method: "manual" as const,
		});
		workspace.store.saveAlignment([pair([1, 2], 1), pair([3, 3], 3), pair([4, 4], 4)]);
		const { raw } = LANGUAGES.zh;
		const two = raw(2)[0] ?? "-";
		// The terms reply names T2 whenever the request carries raw 2.
		const base = responder("zh", verbatimExamples("zh"));
		const { fake, engines } = fakeProvider({
			respond: (request) =>
				request.json === TERMS_SCHEMA && request.body.includes(two)
					? { kind: "ok", text: JSON.stringify({ terms: [...LANGUAGES.zh.terms, t2] }) }
					: base(request),
		});
		await learn(workspace, engines, 0);
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.source)).toContain(t2.source);

		// `align --set raw:1=human:1`, then raw 2 is flagged.
		workspace.store.saveAlignment([
			pair([1, 1], 1),
			pair([2, 2], null),
			pair([3, 3], 3),
			pair([4, 4], 4),
		]);
		flag(workspace, 2);
		const first = fake.calls.length;
		await learn(workspace, engines, 0);
		const relearned = fake.calls.slice(first);
		expect(
			relearned.some(
				(c) =>
					c.json === TERMS_SCHEMA && c.body.includes(raw(1)[0] ?? "-") && !c.body.includes(two),
			),
		).toBe(true);
		expect(workspace.store.getMeta("learn:terms:1")).toBeNull();
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.source)).not.toContain(t2.source);

		await runStep(prepassStep(workspace, engines, workspace.store.startRun("prepass"), null));
		for (const call of fake.calls.slice(first)) {
			expect(sent(call)).not.toContain(t2.source);
			expect(sent(call)).not.toContain(t2.rendering);
		}
	});

	test("A19: a chapter flagged, then reimported clean, is learned again from its new text", async () => {
		const { workspace, cleanup } = tempWorkspace("zh");
		cleanups.push(cleanup);
		oneToOneBook(workspace, 4);
		const two = LANGUAGES.zh.raw(2)[0] ?? "-";
		const base = responder("zh", verbatimExamples("zh"));
		const { fake, engines } = fakeProvider({
			respond: (request) =>
				request.json === TERMS_SCHEMA && request.body.includes(two)
					? { kind: "ok", text: JSON.stringify({ terms: [...LANGUAGES.zh.terms, t2] }) }
					: base(request),
		});
		await learn(workspace, engines, 0);
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.source)).toContain(t2.source);
		flag(workspace, 2);

		// The raw side is reimported with new text for chapter 2, and aligned again.
		const alignment = workspace.store.getAlignment();
		const chapters = workspace.store.listChapters("raw").map((c) => {
			const text = workspace.store.getChapter("raw", c.index)?.text ?? "";
			return c.index === 2
				? { ...c, text: "王明在竹林里练剑。这是新的一章。", sha256: "new-2" }
				: { ...c, text };
		});
		workspace.store.replaceChapters("raw", chapters);
		workspace.store.saveAlignment(alignment);
		const generation = workspace.store.clearance();
		expect(currentLearned(workspace, generation)).toBeNull();
		const options = {
			purpose: "translate" as const,
			range: null,
			limit: null,
			retryFlagged: false,
			choice: workspace.config.translate,
		};
		expect(() => translateStep(workspace, engines, 1, options)).toThrow(/out of date/);

		const first = fake.calls.length;
		await learn(workspace, engines, 0);
		const relearned = fake.calls.slice(first);
		expect(relearned.some((c) => c.json === TERMS_SCHEMA && c.body.includes("这是新的一章"))).toBe(
			true,
		);
		expect(workspace.loadLearned()?.glossary.entries.map((e) => e.source)).not.toContain(t2.source);
		for (const call of relearned) expect(sent(call)).not.toContain(t2.rendering);
	});

	test("a group whose terms call keeps failing adds no terms; finish sends nothing for it and the bundle is current", async () => {
		const workspace = book("zh");
		const failing = (r: EngineRequest) =>
			r.json === TERMS_SCHEMA && r.body.startsWith("Source chapters 3:");
		const respond = responder("zh", []);
		const { fake, engines } = fakeProvider({
			respond: (r) => (failing(r) ? { kind: "refusal", category: "violence" } : respond(r)),
		});
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		const signal = new AbortController().signal;
		for (const job of step.jobs) await step.worker(job, signal).catch(() => undefined);
		await step.finish?.(signal);
		expect(fake.calls.filter(failing)).toHaveLength(1);
		expect(currentLearned(workspace, workspace.store.clearance())).not.toBeNull();
		const again = learnStep(workspace, engines, workspace.store.startRun("learn"), {
			holdout: HOLDOUT,
		});
		expect(again.jobs.map((j) => j.id)).toEqual(["learn:3"]);
	});

	test("A21: the length ratio comes from the sendable training groups only", async () => {
		const { workspace, cleanup } = tempWorkspace("zh");
		cleanups.push(cleanup);
		const ratios = [2, 3, 9];
		// Distinct texts: chapters with one text share its flags.
		const hanzi = ["王", "李", "张"];
		const raw = ratios.map((_, i) =>
			chapter("raw", i + 1, `第${i + 1}章`, [(hanzi[i] ?? "").repeat(100)]),
		);
		const human = ratios.map((r, i) =>
			chapter("human", i + 1, `Chapter ${i + 1}`, ["a".repeat(100 * r)]),
		);
		workspace.store.replaceChapters("raw", [
			...raw,
			chapter("raw", 4, "第4章", ["赵".repeat(100)]),
		]);
		workspace.store.replaceChapters("human", human);
		workspace.store.saveAlignment(
			raw.map((c) => ({
				raw: { from: c.index, to: c.index },
				human: { from: c.index, to: c.index },
				confidence: 1,
				method: "auto" as const,
			})),
		);
		saveNotes(workspace, 3, [], true);
		const { engines } = fakeProvider({ respond: responder("zh", []) });
		await learn(workspace, engines, 0);
		expect(workspace.loadLearned()?.lengthRatio).toBe(2.5);

		flag(workspace, 1);
		const translate = fakeProvider();
		const options = {
			purpose: "translate" as const,
			range: null,
			limit: null,
			retryFlagged: true,
			choice: workspace.config.translate,
		};
		expect(() => translateStep(workspace, translate.engines, 1, options)).toThrow(/out of date/);
		expect(translate.fake.calls).toHaveLength(0);
	});

	test("a relearn keeps hand edits while the bundle is current, and only manual entries once it is stale", async () => {
		const workspace = book("zh");
		const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await learn(workspace, engines);
		const saved = workspace.loadLearned();
		if (!saved) throw new Error("nothing learned");
		// The owner renames a locked human entry and adds a manual one, by hand.
		const [first, ...rest] = saved.glossary.entries;
		if (!first) throw new Error("no entries");
		const manual = {
			...first,
			source: "秘名",
			rendering: "Hidden Name",
			origin: "manual" as const,
		};
		const edited = [{ ...first, rendering: "Edited By Hand" }, ...rest, manual];
		writeFileSync(workspace.paths.glossary, JSON.stringify({ ...saved.glossary, entries: edited }));
		const kept = await learn(workspace, engines);
		expect(kept.rebuilt).toBeNull();
		const renderings = () => workspace.loadLearned()?.glossary.entries.map((e) => e.rendering);
		expect(renderings()).toEqual(expect.arrayContaining(["Edited By Hand", "Hidden Name"]));

		saveNotes(workspace, CHAPTERS, [], false);
		flag(workspace, CHAPTERS);
		const rebuilt = await learn(workspace, engines);
		expect(rebuilt.rebuilt).toBe(
			`raw chapter ${CHAPTERS} was flagged for sexual content involving minors`,
		);
		expect(renderings()).toContain("Hidden Name");
		expect(renderings()).toContain(first.rendering);
		expect(renderings()).not.toContain("Edited By Hand");
	});

	test("a learn rerun after a flag outside training makes no paid call and is current", async () => {
		const workspace = book("zh");
		const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await learn(workspace, engines);
		const before = workspace.loadLearned();
		saveNotes(workspace, CHAPTERS, [], false);
		flag(workspace, CHAPTERS);
		const again = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await learn(workspace, again.engines);
		expect(again.fake.calls).toHaveLength(0);
		expect(workspace.store.spendByPurpose().reduce((n, r) => n + r.calls, 0)).toBe(
			2 * (CHAPTERS - HOLDOUT) + 2,
		);
		const after = currentLearned(workspace, workspace.store.clearance());
		expect(after?.glossary).toEqual(before?.glossary);
	});

	test("a changed holdout raises the generation before the step reads it, and the saved bundle is current", async () => {
		const workspace = book("zh");
		const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		await learn(workspace, engines);
		const generation = workspace.store.clearance();
		await learn(workspace, engines, HOLDOUT + 1);
		expect(workspace.store.clearance()).toBe(generation + 1);
		expect(workspace.store.clearanceReason()).toBe("the holdout changed");
		expect(currentLearned(workspace, generation + 1)).not.toBeNull();
	});
});

test("U71: the plan counts the style call when a content check still to run can change its pairs", async () => {
	const workspace = book("zh");
	const { engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
	await learn(workspace, engines);
	// Raw chapter 1 comes back from a reimport under a new title: same text, no notes. The style
	// reply cached for the same pairs would answer, unless chapter 1's check now blocks it.
	const groups = workspace.store.getAlignment();
	const lang = LANGUAGES.zh;
	workspace.store.replaceChapters(
		"raw",
		Array.from({ length: CHAPTERS }, (_, i) =>
			chapter("raw", i + 1, i === 0 ? "新しい題" : `第${i + 1}章`, lang.raw(i + 1)),
		),
	);
	workspace.store.saveAlignment(groups);
	expect(workspace.store.getNotes(1)).toBeNull();

	const planned = learnStep(workspace, engines, 0, { holdout: HOLDOUT, planOnly: true }).calls;
	const blocking = fakeProvider({ respond: responder("zh", verbatimExamples("zh"), [1]) });
	await learn(workspace, blocking.engines);
	// The check blocked chapter 1, so the style call went out, priced in the plan.
	expect(blocking.fake.calls.filter((c) => c.json === STYLE_SCHEMA)).toHaveLength(1);
	expect(planned.translate.calls).toBe(2);
});
