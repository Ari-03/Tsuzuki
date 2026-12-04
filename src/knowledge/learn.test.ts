import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Workspace } from "../core/store.ts";
import type { SourceLang } from "../core/types.ts";
import { EngineError, type EngineRequest } from "../engines/engine.ts";
import type { FakeReply } from "../engines/fake.ts";
import {
	holdoutStart,
	learnStep,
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

// Scripted replies: the language's terms, a style guide with the given examples, and a voice per character asked for.
function responder(lang: SourceLang, examples: StyleExamples) {
	return (request: EngineRequest): FakeReply => {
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

			// Calls: one per training group, the style guide and the voices.
			expect(fake.calls).toHaveLength(CHAPTERS - HOLDOUT + 2);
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
			{ rawIndex: 1, source: raw(1).join("\n\n"), translation: human(1).join("\n\n") },
			{ rawIndex: 8, source: raw(8).join("\n\n"), translation: human(8).join("\n\n") },
		]);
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

	test("a group flagged for minors after the step is built is never sent and is counted", async () => {
		const workspace = book("zh");
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		expect(step.jobs).toHaveLength(CHAPTERS);
		// A concurrent translate flags raw 3 once the jobs are listed.
		workspace.store.saveNotes({
			rawIndex: 3,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
			model: "claude-haiku-5-5",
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
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
			model: "claude-haiku-5-5",
		});
		const { fake, engines } = fakeProvider({ respond: responder("zh", verbatimExamples("zh")) });
		const step = learnStep(workspace, engines, workspace.store.startRun("learn"), { holdout: 0 });
		expect(step.skipped).toBe(1);
		expect(step.jobs).toHaveLength(CHAPTERS - 1);
		await runStep(step);
		const [rawOpening, humanOpening] = [LANGUAGES.zh.raw(3)[0], LANGUAGES.zh.human(3)[0]];
		for (const call of fake.calls) {
			expect(call.body).not.toContain(rawOpening);
			expect(call.body).not.toContain(humanOpening);
		}
	});
});
