import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	BOOKS,
	fakeEngines,
	HOLDOUT,
	HUMAN,
	machineChapter,
	makeFixtures,
	prepareNovel,
	RAW,
	reply,
	tsuzuki,
} from "../../tests/e2e/helpers.ts";
import type { RunController } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import { EngineError, type EngineProvider } from "../engines/engine.ts";
import { createFakeEngine } from "../engines/fake.ts";
import { NOTES_SCHEMA, SAME_SCHEMA, STYLE_SCHEMA, VOICES_SCHEMA } from "../knowledge/index.ts";
import { openWorkspace } from "../store/index.ts";
import type { JobOutcome } from "./drive.ts";
import { FAKE_ENGINE_META_KEY } from "./engines.ts";
import {
	InvalidOverride,
	PlanChanged,
	planAlign,
	planLearn,
	planTranslate,
	prepareRun,
	type RunHooks,
	type RunOverrides,
	type RunRequest,
	type TranslateRequest,
} from "./runs.ts";

let cleanups: (() => void)[] = [];
afterEach(() => {
	// Workspaces close before their folders go.
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
});

/** The novel's folder after init and import, plus align unless `align` is false. */
async function importedNovel(align = true) {
	const { root, novel, cleanup } = await makeFixtures("zh");
	cleanups.push(cleanup);
	const steps = [
		["init", novel, "--lang", "zh", "--title", "T"],
		["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
		...(align ? [["align", "-C", novel]] : []),
	];
	for (const args of steps) expect((await tsuzuki(args)).code).toBe(0);
	return novel;
}

/** A novel taken through prepass with `engines` (default: the fake that answers everything). */
async function learnedNovel(engines: EngineProvider = fakeEngines("zh").engines) {
	const { novel, cleanup } = await prepareNovel("zh", engines);
	cleanups.push(cleanup);
	return novel;
}

/** Opens the novel holding its lock, as the CLI and the run manager do around a run. */
function open(novel: string) {
	const workspace = openWorkspace(novel, { exclusive: "test" });
	cleanups.push(() => workspace.close());
	return workspace;
}

/** Hooks for a run nobody watches: a pause ends it, warnings are collected. */
function quietHooks(warnings: string[] = []): RunHooks {
	return { endOnPause: () => true, warn: (line) => warnings.push(line) };
}

const unavailable: EngineProvider = (id) => ({
	kind: "unavailable",
	id,
	reason: "no key in the test",
});

/** A translate request over the default range with `run`'s overrides. */
function translateRequest(
	run: RunOverrides = {},
): Extract<TranslateRequest, { command: "translate" }> {
	return {
		command: "translate",
		range: null,
		limit: null,
		retryFlagged: false,
		retryRefused: false,
		run,
	};
}

describe("preconditions", () => {
	test("each command refuses with its sentence and records nothing", async () => {
		const workspace = open(await importedNovel(false));
		const { engines, fake } = fakeEngines("zh");
		expect(() => prepareRun(workspace, engines, { command: "learn", holdout: null })).toThrow(
			"No alignment yet. Run `tsuzuki align` first.",
		);
		const noGlossary = "No glossary yet. Run `tsuzuki learn` first.";
		expect(() => prepareRun(workspace, engines, { command: "prepass", range: null })).toThrow(
			noGlossary,
		);
		const translate = translateRequest();
		expect(() => prepareRun(workspace, engines, translate)).toThrow(noGlossary);
		expect(() => planTranslate(workspace, engines, translate)).toThrow(noGlossary);
		const evalRequest: RunRequest = { command: "eval", judge: false, run: {} };
		expect(() => prepareRun(workspace, engines, evalRequest)).toThrow(noGlossary);
		expect(workspace.store.listRuns()).toEqual([]);
		expect(fake.calls).toHaveLength(0);
	});

	test("learn names the missing engine and how to set it up", async () => {
		const workspace = open(await importedNovel());
		expect(() => prepareRun(workspace, unavailable, { command: "learn", holdout: null })).toThrow(
			/^Engine claude-api is unavailable \(no key in the test\)\. Set ANTHROPIC_API_KEY/,
		);
	});

	test("prepass, translate and eval name the missing engine; a bad model is an InvalidOverride", async () => {
		const workspace = open(await learnedNovel());
		const runs = workspace.store.listRuns().length;
		const unavailableSentence = /^Engine claude-api is unavailable/;
		expect(() => prepareRun(workspace, unavailable, { command: "prepass", range: null })).toThrow(
			unavailableSentence,
		);
		// Translate and eval need only the engines their plan routes to; here none is usable (U69).
		const noEngine =
			/^No engine can be used: claude-api is unavailable \(no key in the test\) and openai-api/;
		const translate = translateRequest({ budgetUsd: 50 });
		expect(() => prepareRun(workspace, unavailable, translate)).toThrow(noEngine);
		const evalRequest: RunRequest = { command: "eval", judge: false, run: {} };
		expect(() => prepareRun(workspace, unavailable, evalRequest)).toThrow(noEngine);
		// A refused precondition saves no budget.
		expect(workspace.config.budgetUsd).not.toBe(50);

		const { engines } = fakeEngines("zh");
		const badModel = { ...translate, run: { model: "gpt-6.2-sol" } };
		expect(() => prepareRun(workspace, engines, badModel)).toThrow(InvalidOverride);
		expect(() => planTranslate(workspace, engines, badModel)).toThrow(
			/cannot run on engine claude-api/,
		);
		expect(workspace.store.listRuns()).toHaveLength(runs);
	});
});

describe("settings a run saves", () => {
	test("a budgetUsd override is saved by prepareRun, and planTranslate saves nothing", async () => {
		const novel = await learnedNovel();
		const workspace = open(novel);
		const configPath = join(novel, "tsuzuki.json");
		const before = readFileSync(configPath, "utf8");
		const runs = workspace.store.listRuns().length;
		const { engines, fake } = fakeEngines("zh");
		const request = translateRequest({ budgetUsd: 42 });

		planTranslate(workspace, engines, request);
		expect(readFileSync(configPath, "utf8")).toBe(before);
		expect(workspace.store.listRuns()).toHaveLength(runs);
		expect(fake.calls).toHaveLength(0);

		prepareRun(workspace, engines, request);
		expect(JSON.parse(readFileSync(configPath, "utf8")).budgetUsd).toBe(42);
		expect(workspace.store.listRuns()).toHaveLength(runs);
		expect(fake.calls).toHaveLength(0);
	});

	test("learn with a holdout saves it and reports the glossary", async () => {
		const novel = await importedNovel();
		const workspace = open(novel);
		const prepared = prepareRun(workspace, fakeEngines("zh").engines, {
			command: "learn",
			holdout: 3,
		});
		expect(prepared.choice).toEqual(workspace.config.cheap);
		const { outcome, lines } = await prepared.run(quietHooks());
		expect(outcome.kind).toBe("finished");
		expect(JSON.parse(readFileSync(join(novel, "tsuzuki.json"), "utf8")).holdout).toBe(3);
		expect(lines.at(-1)).toMatch(/^Glossary: \d+ entries in .*glossary\.json\.$/);
	});
});

describe("runs", () => {
	test("translate runs exactly the planned jobs and names the EPUB", async () => {
		const workspace = open(await learnedNovel());
		const { engines, fake } = fakeEngines("zh");
		const request = translateRequest({ concurrency: 2 });
		const plan = planTranslate(workspace, engines, request);
		expect(plan.jobs).toBe(RAW - HUMAN);
		expect(plan.estimateUsd).toBeGreaterThan(0);
		expect(plan.prompt?.rawIndex).toBe(HUMAN + 1);
		expect(plan.prompt?.body).toContain("## Chapter to translate");

		const prepared = prepareRun(workspace, engines, request);
		expect(prepared.concurrency).toBe(2);
		const warnings: string[] = [];
		const { outcome, lines } = await prepared.run(quietHooks(warnings));
		expect(outcome.kind).toBe("finished");
		expect(fake.calls.filter((c) => c.purpose === "translate")).toHaveLength(plan.jobs);
		expect(outcome.snapshot.done + outcome.snapshot.flagged).toBe(plan.jobs);
		expect(lines).toEqual([`EPUB: ${workspace.paths.epub}`]);
		expect(existsSync(workspace.paths.epub)).toBe(true);
		expect(warnings).toEqual([]);
		// Nothing is left to plan.
		expect(planTranslate(workspace, engines, request)).toMatchObject({ jobs: 0, prompt: null });
	});

	test("eval runs the planned holdout and names its report", async () => {
		const workspace = open(await learnedNovel());
		const { engines, fake } = fakeEngines("zh");
		const request: TranslateRequest = { command: "eval", judge: false, run: {} };
		const plan = planTranslate(workspace, engines, request);
		expect(plan.jobs).toBe(HOLDOUT);

		const { outcome, lines } = await prepareRun(workspace, engines, request).run(quietHooks());
		expect(outcome.kind).toBe("finished");
		expect(fake.calls.filter((c) => c.purpose === "eval")).toHaveLength(plan.jobs);
		const reportPath = /^Report: (\S+)$/.exec(lines.join("\n"))?.[1] ?? "";
		expect(reportPath).toMatch(/eval\/report-\d+\.md$/);
		expect(existsSync(reportPath)).toBe(true);
	});

	test("a judged eval plans its judge calls apart from the chapters, and makes just those", async () => {
		// The judge answers with valid scores, so a verdict is saved and not asked for again.
		const scores = { accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] };
		const { engines, fake } = fakeEngines("zh", (request) =>
			request.purpose === "eval-judge"
				? { kind: "ok", text: JSON.stringify(scores) }
				: reply("zh", request),
		);
		const workspace = open(await learnedNovel());
		const plain: TranslateRequest = { command: "eval", judge: false, run: {} };
		const judged: TranslateRequest = { command: "eval", judge: true, run: {} };
		const judgeCalls = () => fake.calls.filter((c) => c.purpose === "eval-judge").length;

		expect(planTranslate(workspace, engines, plain).judge).toBeNull();
		await prepareRun(workspace, engines, plain).run(quietHooks());
		expect(judgeCalls()).toBe(0);

		// The chapters are translated already, yet the judge still has every group to score.
		const plan = planTranslate(workspace, engines, judged);
		expect(plan.jobs).toBe(0);
		expect(plan.estimateUsd).toBe(0);
		expect(plan.judge?.calls).toBe(HOLDOUT);
		expect(plan.judge?.estimateUsd).toBeGreaterThan(0);
		await prepareRun(workspace, engines, judged).run(quietHooks());
		expect(judgeCalls()).toBe(HOLDOUT);

		// Saved verdicts are reused: nothing is planned, and nothing is sent.
		expect(planTranslate(workspace, engines, judged).judge).toMatchObject({ calls: 0 });
		await prepareRun(workspace, engines, judged).run(quietHooks());
		expect(judgeCalls()).toBe(HOLDOUT);
	});

	test("a judged first eval plans a judge call for each group it translates", async () => {
		const workspace = open(await learnedNovel());
		const { engines, fake } = fakeEngines("zh");
		const request: TranslateRequest = { command: "eval", judge: true, run: {} };
		const plan = planTranslate(workspace, engines, request);
		expect(plan.jobs).toBe(HOLDOUT);
		expect(plan.judge?.calls).toBe(HOLDOUT);
		await prepareRun(workspace, engines, request).run(quietHooks());
		expect(fake.calls.filter((c) => c.purpose === "eval-judge")).toHaveLength(HOLDOUT);
	});

	test("onlyFlagged redoes flagged chapters and leaves pending ones in the range alone", async () => {
		// Chapters 11 and 13 come back with untranslated source text, so QC flags them.
		const flaggedOnce = new Set([HUMAN + 1, RAW]);
		const flagging = fakeEngines("zh", (request) => {
			const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(request.body)?.[1] ?? 0);
			return request.purpose === "translate" && flaggedOnce.has(n)
				? { kind: "ok", text: `${machineChapter("zh", n)}\n\n${BOOKS.zh.raw(n).join("\n\n")}` }
				: reply("zh", request);
		});
		const workspace = open(await learnedNovel());
		const middle = HUMAN + 2;
		const redo = {
			command: "translate",
			range: { from: HUMAN + 1, to: RAW },
			limit: null,
			retryFlagged: true,
			retryRefused: false,
			onlyFlagged: true,
			run: {},
		} satisfies TranslateRequest;
		for (const index of flaggedOnce) {
			const one: TranslateRequest = {
				...redo,
				range: { from: index, to: index },
				retryFlagged: false,
				onlyFlagged: false,
			};
			await prepareRun(workspace, flagging.engines, one).run(quietHooks());
		}
		const status = (i: number) => workspace.store.latestTranslation(i, "translate")?.status;
		expect([...flaggedOnce].map(status)).toEqual(["flagged", "flagged"]);
		expect(status(middle)).toBeUndefined();

		const { engines, fake } = fakeEngines("zh");
		const plan = planTranslate(workspace, engines, redo);
		expect(plan.jobs).toBe(2);
		expect(plan.prompt?.body).toContain("problems");
		await prepareRun(workspace, engines, redo).run(quietHooks());
		const sent = fake.calls.filter((c) => c.purpose === "translate");
		expect(sent).toHaveLength(2);
		expect(sent.some((c) => c.body.includes(`第${middle}章`))).toBe(false);
		expect(status(middle)).toBeUndefined();

		// The CLI's --retry-flagged keeps its meaning: the pending chapter in the range goes too.
		const cli = { ...redo, onlyFlagged: false };
		expect(planTranslate(workspace, engines, cli).jobs).toBe(1);
	});

	test("chapters without prepass notes are left out with a warning through the hooks", async () => {
		const workspace = open(await importedNovel());
		const { engines, fake } = fakeEngines("zh");
		await prepareRun(workspace, engines, { command: "learn", holdout: HOLDOUT }).run(quietHooks());
		const plan = planTranslate(workspace, engines, translateRequest());
		expect(plan).toMatchObject({ jobs: 0, needsPrepass: [11, 12, 13], prompt: null });

		const calls = fake.calls.length;
		const warnings: string[] = [];
		const { outcome } = await prepareRun(workspace, engines, translateRequest()).run(
			quietHooks(warnings),
		);
		expect(outcome.kind).toBe("finished");
		expect(fake.calls).toHaveLength(calls);
		expect(warnings).toEqual([
			"Warning: 3 chapters in range have no current prepass notes and were skipped until a successful `tsuzuki prepass` checks them: 11, 12, 13",
		]);
	});

	test("the planned prompt skips a blocked chapter, which stays a job", async () => {
		// The content check of raw chapter 11, the first to translate, is refused: it is blocked.
		const { engines } = fakeEngines("zh", (request) =>
			request.json === NOTES_SCHEMA && request.body.startsWith(`Chapter ${HUMAN + 1}:`)
				? { kind: "refusal" }
				: reply("zh", request),
		);
		const workspace = open(await learnedNovel(engines));
		const plan = planTranslate(workspace, engines, translateRequest());
		// U50: the blocked chapter is saved without a call, so it is neither sent nor priced.
		expect(plan.jobs).toBe(RAW - HUMAN - 1);
		expect(plan.blocked).toBe(1);
		const sent = planTranslate(workspace, engines, {
			...translateRequest(),
			range: { from: HUMAN + 2, to: RAW },
		});
		expect(plan.estimateUsd).toBe(sent.estimateUsd);
		expect(plan.prompt?.rawIndex).toBe(HUMAN + 2);
		expect(plan.prompt?.body).not.toContain(`第${HUMAN + 1}章`);
	});
});

const SCORES = JSON.stringify({ accuracy: 4, fluency: 4, styleMatch: 4, mistranslations: [] });

// Flags raw chapter `n`'s clean notes for minors, which raises the generation.
function flag(workspace: Workspace, n: number) {
	const notes = workspace.store.getNotes(n);
	if (!notes) throw new Error(`no notes for raw chapter ${n}`);
	workspace.store.saveNotes({
		...notes,
		contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
	});
}

// `tsuzuki learn` then `tsuzuki prepass`, as after a raise.
async function rebuild(workspace: Workspace, engines: EngineProvider) {
	await prepareRun(workspace, engines, { command: "learn", holdout: null }).run(quietHooks());
	await prepareRun(workspace, engines, { command: "prepass", range: null }).run(quietHooks());
}

describe("round 3", () => {
	test("U28: a start confirmed before a flag is refused and records nothing; the plan as it is now starts", async () => {
		const workspace = open(await learnedNovel());
		const { engines, fake } = fakeEngines("zh");
		const request = translateRequest();
		const before = planTranslate(workspace, engines, request);
		expect(before.revision).toMatch(/^[0-9a-f]{64}$/);
		expect(planTranslate(workspace, engines, request).revision).toBe(before.revision);

		flag(workspace, HUMAN + 2);
		await prepareRun(workspace, engines, { command: "learn", holdout: null }).run(quietHooks());
		await prepareRun(workspace, engines, { command: "prepass", range: null }).run(quietHooks());
		const runs = workspace.store.listRuns().length;
		const calls = fake.calls.length;
		const stale = { ...request, confirmed: before.revision };
		expect(() => prepareRun(workspace, engines, stale)).toThrow(PlanChanged);
		expect(() => prepareRun(workspace, engines, stale)).toThrow(
			"What this run would send has changed since you confirmed it. Look at the numbers again, then start.",
		);
		expect(workspace.store.listRuns()).toHaveLength(runs);
		expect(fake.calls).toHaveLength(calls);

		const now = planTranslate(workspace, engines, request);
		expect(now.revision).not.toBe(before.revision);
		const { outcome } = await prepareRun(workspace, engines, {
			...request,
			confirmed: now.revision,
		}).run(quietHooks());
		expect(outcome.kind).toBe("finished");
	});

	test("U25: a judge refusal naming minors on the last call pauses the eval and publishes no report", async () => {
		const last = BOOKS.zh.raw(HUMAN)[0] ?? "-";
		const { engines, fake } = fakeEngines("zh", (request) =>
			request.purpose !== "eval-judge"
				? reply("zh", request)
				: request.body.includes(last)
					? { kind: "refusal", category: "involves a minor" }
					: { kind: "ok", text: SCORES },
		);
		const workspace = open(await learnedNovel());
		const { outcome } = await prepareRun(workspace, engines, {
			command: "eval",
			judge: true,
			run: {},
		}).run(quietHooks());
		expect(outcome).toMatchObject({
			kind: "paused",
			reason: { kind: "engine", error: "clearance-changed" },
		});
		expect(fake.calls.filter((c) => c.purpose === "eval-judge")).toHaveLength(HOLDOUT);
		for (const name of [`report-${outcome.runId}.md`, `report-${outcome.runId}.json`]) {
			expect(existsSync(join(workspace.paths.evalDir, name))).toBe(false);
		}
	});

	test("U35: a job priced by estimate says so through onJob", async () => {
		const workspace = open(await learnedNovel());
		const fake = createFakeEngine({
			id: "claude-plan",
			respond: (request) => reply("zh", request),
		});
		const engines: EngineProvider = () => ({ kind: "ready", engine: fake });
		const jobs: JobOutcome[] = [];
		await prepareRun(workspace, engines, translateRequest()).run({
			...quietHooks(),
			onJob: (_, result) => jobs.push(result),
		});
		expect(jobs).toHaveLength(RAW - HUMAN);
		for (const job of jobs) expect(job).toMatchObject({ kind: "saved", costIsEstimate: true });
	});

	test("U20: the plan counts restamped and retranslated chapters", async () => {
		const workspace = open(await learnedNovel());
		const { engines } = fakeEngines("zh");
		await prepareRun(workspace, engines, translateRequest()).run(quietHooks());
		flag(workspace, 2);
		await prepareRun(workspace, engines, { command: "learn", holdout: null }).run(quietHooks());
		await prepareRun(workspace, engines, { command: "prepass", range: null }).run(quietHooks());
		const plan = planTranslate(workspace, engines, translateRequest());
		expect(plan.restamped + plan.retranslated).toBe(RAW - HUMAN);
		expect(plan.jobs).toBe(plan.retranslated);
	});
});

describe("round 4", () => {
	const plain: TranslateRequest = { command: "eval", judge: false, run: {} };
	const judged: TranslateRequest = { command: "eval", judge: true, run: {} };
	const scoring = () =>
		fakeEngines("zh", (request) =>
			request.purpose === "eval-judge" ? { kind: "ok", text: SCORES } : reply("zh", request),
		);

	test("U37: an eval whose rows restamp plans the judge calls it makes, and finds saved verdicts", async () => {
		const { engines, fake } = scoring();
		const judgeCalls = () => fake.calls.filter((c) => c.purpose === "eval-judge").length;
		const workspace = open(await learnedNovel());
		await prepareRun(workspace, engines, plain).run(quietHooks());
		// A chapter after the holdout is flagged: the holdout's eval rows go stale and restamp.
		flag(workspace, RAW);
		await rebuild(workspace, engines);

		const plan = planTranslate(workspace, engines, judged);
		expect(plan.jobs).toBe(0);
		expect(plan.restamped).toBe(HOLDOUT);
		expect(plan.judge).toMatchObject({ calls: HOLDOUT, groups: { eligible: HOLDOUT, scored: 0 } });
		await prepareRun(workspace, engines, { ...judged, confirmed: plan.revision }).run(quietHooks());
		expect(judgeCalls()).toBe(plan.judge?.calls ?? -1);

		// After another raise the verdicts are found through the rows that will restamp.
		flag(workspace, RAW - 1);
		await rebuild(workspace, engines);
		expect(planTranslate(workspace, engines, judged).judge).toMatchObject({
			calls: 0,
			groups: { eligible: HOLDOUT, scored: HOLDOUT },
		});
	});

	test("U41: a budget changed after the plan was confirmed refuses the start", async () => {
		const workspace = open(await learnedNovel());
		const { engines } = fakeEngines("zh");
		workspace.saveConfig({ ...workspace.config, budgetUsd: 5 });
		const request = translateRequest();
		const plan = planTranslate(workspace, engines, request);
		workspace.saveConfig({ ...workspace.config, budgetUsd: null });
		const runs = workspace.store.listRuns().length;
		expect(() => prepareRun(workspace, engines, { ...request, confirmed: plan.revision })).toThrow(
			PlanChanged,
		);
		expect(workspace.store.listRuns()).toHaveLength(runs);
		// A start that sets the budget the plan showed is the plan confirmed.
		const capped = { ...translateRequest({ budgetUsd: 5 }) };
		expect(planTranslate(workspace, engines, capped).revision).toBe(plan.revision);
	});

	test("U42: a pause between judge calls makes no further call; the next eval judges the rest", async () => {
		const held: { controller: RunController | null } = { controller: null };
		const { engines, fake } = fakeEngines("zh", (request) => {
			if (request.purpose !== "eval-judge") return reply("zh", request);
			held.controller?.pause();
			return { kind: "ok", text: SCORES };
		});
		const judgeCalls = () => fake.calls.filter((c) => c.purpose === "eval-judge").length;
		const workspace = open(await learnedNovel());
		const first = await prepareRun(workspace, engines, judged).run({
			...quietHooks(),
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		expect(first.outcome).toMatchObject({ kind: "paused", reason: { kind: "user" } });
		expect(judgeCalls()).toBe(1);
		expect(first.lines).toEqual([]);

		held.controller = null;
		const second = await prepareRun(workspace, engines, judged).run(quietHooks());
		expect(second.outcome.kind).toBe("finished");
		// The first group's verdict comes from the cache.
		expect(judgeCalls()).toBe(HOLDOUT);
	});

	test("U42: a pause during learn's style call sends no voices call; learn again finishes", async () => {
		const held: { controller: RunController | null } = { controller: null };
		const { engines, fake } = fakeEngines("zh", (request) => {
			if (request.json === STYLE_SCHEMA) held.controller?.pause();
			return reply("zh", request);
		});
		const schemas = () => fake.calls.map((c) => c.json);
		const workspace = open(await importedNovel());
		const learn: RunRequest = { command: "learn", holdout: HOLDOUT };
		const first = await prepareRun(workspace, engines, learn).run({
			...quietHooks(),
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		expect(first.outcome).toMatchObject({ kind: "paused", reason: { kind: "user" } });
		expect(schemas().filter((s) => s === STYLE_SCHEMA)).toHaveLength(1);
		expect(schemas()).not.toContain(VOICES_SCHEMA);

		held.controller = null;
		const second = await prepareRun(workspace, engines, learn).run(quietHooks());
		expect(second.outcome.kind).toBe("finished");
		expect(schemas().filter((s) => s === STYLE_SCHEMA)).toHaveLength(1);
		expect(schemas()).toContain(VOICES_SCHEMA);
	});

	test("U47: Redo's preview after a restamp is the prompt the run sends first", async () => {
		const flagged = new Set([HUMAN + 1, RAW]);
		const flagging = fakeEngines("zh", (request) => {
			const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(request.body)?.[1] ?? 0);
			return request.purpose === "translate" && flagged.has(n)
				? { kind: "ok", text: `${machineChapter("zh", n)}\n\n${BOOKS.zh.raw(n).join("\n\n")}` }
				: reply("zh", request);
		});
		const workspace = open(await learnedNovel());
		await prepareRun(workspace, flagging.engines, translateRequest()).run(quietHooks());
		// Chapter 12 is flagged; chapter 11's prompt does not carry it, so its flagged row restamps.
		flag(workspace, HUMAN + 2);
		await rebuild(workspace, flagging.engines);

		const { engines, fake } = fakeEngines("zh");
		const redo = {
			command: "translate",
			range: { from: HUMAN + 1, to: RAW },
			limit: null,
			retryFlagged: true,
			retryRefused: false,
			onlyFlagged: true,
			run: {},
		} satisfies TranslateRequest;
		const plan = planTranslate(workspace, engines, redo);
		expect(plan.prompt?.rawIndex).toBe(HUMAN + 1);
		await prepareRun(workspace, engines, redo).run(quietHooks());
		const [first] = fake.calls.filter((c) => c.purpose === "translate");
		expect(first?.body).toContain("problems");
		expect(plan.prompt?.body).toBe(first?.body ?? "");
	});
});

describe("round 5", () => {
	// Flushes until `done` holds, failing after many rounds.
	async function until(done: () => boolean) {
		for (let i = 0; i < 500; i++) {
			if (done()) return;
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		throw new Error("condition not reached");
	}

	test("U57: a fallback after a refusal does not start while the run is paused; resume sends it", async () => {
		const held: { controller: RunController | null } = { controller: null };
		const first = HUMAN + 1;
		const { engines, fake } = fakeEngines("zh", (request) => {
			const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(request.body)?.[1] ?? 0);
			if (request.purpose !== "translate" || n !== first) return reply("zh", request);
			// The fallback (an OpenAI model) answers; the primary refuses as pause is pressed.
			if (request.model.startsWith("gpt-")) return reply("zh", request);
			held.controller?.pause();
			return { kind: "refusal" };
		});
		const fallbacks = () =>
			fake.calls.filter((c) => c.purpose === "translate" && c.model.startsWith("gpt-")).length;
		const workspace = open(await learnedNovel());
		const running = prepareRun(workspace, engines, {
			...translateRequest(),
			limit: 1,
		}).run({
			endOnPause: () => false,
			warn: () => {},
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		await until(() => held.controller?.snapshot().state.kind === "paused");
		expect(fallbacks()).toBe(0);
		held.controller?.resume();
		const { outcome } = await running;
		expect(outcome.kind).toBe("finished");
		expect(fallbacks()).toBe(1);
	});

	test("a stop while the fallback is held, then a plain rerun: only the fallback is called, once", async () => {
		const held: { controller: RunController | null } = { controller: null };
		const first = HUMAN + 1;
		const { engines, fake } = fakeEngines("zh", (request) => {
			const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(request.body)?.[1] ?? 0);
			if (request.purpose !== "translate" || n !== first) return reply("zh", request);
			if (request.model.startsWith("gpt-")) return reply("zh", request);
			// The primary refuses as Stop is pressed, so the fallback is held and dropped.
			held.controller?.stop();
			return { kind: "refusal" };
		});
		const calls = (gpt: boolean) =>
			fake.calls.filter(
				(c) =>
					c.purpose === "translate" &&
					c.model.startsWith("gpt-") === gpt &&
					c.body.includes(`## Chapter to translate\n\n第${first}章`),
			).length;
		const workspace = open(await learnedNovel());
		const request = { ...translateRequest(), limit: 1 };
		const stopped = await prepareRun(workspace, engines, request).run({
			...quietHooks(),
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		expect(stopped.outcome.kind).toBe("stopped");
		expect([calls(false), calls(true)]).toEqual([1, 0]);

		// The plan the owner confirms for the rerun names the fallback alone for that chapter.
		held.controller = null;
		const { fallback } = workspace.config;
		if (!fallback) throw new Error("no fallback");
		expect(planTranslate(workspace, engines, request).routes).toEqual([
			{ route: [fallback], chapters: 1 },
		]);
		const { outcome } = await prepareRun(workspace, engines, request).run(quietHooks());
		expect(outcome.kind).toBe("finished");
		expect([calls(false), calls(true)]).toEqual([1, 1]);
		expect(workspace.store.latestTranslation(first, "translate")?.status).toBe("done");
	});

	test("U57: a judge retry after a transient error does not start once pause is pressed", async () => {
		const held: { controller: RunController | null } = { controller: null };
		const { engines, fake } = fakeEngines("zh", (request) => {
			if (request.purpose !== "eval-judge") return reply("zh", request);
			held.controller?.pause();
			return {
				kind: "error",
				error: new EngineError("transient", "try again", { engine: "openai-api" }),
			};
		});
		const judgeCalls = () => fake.calls.filter((c) => c.purpose === "eval-judge").length;
		const workspace = open(await learnedNovel());
		const { outcome } = await prepareRun(workspace, engines, {
			command: "eval",
			judge: true,
			run: {},
		}).run({
			...quietHooks(),
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		expect(outcome).toMatchObject({ kind: "paused", reason: { kind: "user" } });
		expect(judgeCalls()).toBe(1);
	});

	test("U59: a refused chapter's plan is priced on its fallback, and a new fallback model moves the revision", async () => {
		const workspace = open(await learnedNovel());
		const { engines } = fakeEngines("zh");
		await prepareRun(workspace, engines, translateRequest()).run(quietHooks());
		// Chapter RAW was refused by the primary only, so a retry goes to the fallback alone.
		const saved = workspace.store.latestTranslation(RAW, "translate");
		if (!saved) throw new Error(`chapter ${RAW} was not translated`);
		const { id: _, ...row } = saved;
		workspace.store.saveTranslation(
			{ ...row, status: "refused", refusedBy: ["claude-api"], unasked: [], detail: "no" },
			[],
		);
		const retry = { ...translateRequest(), retryRefused: true };
		const fallback = workspace.config.fallback;
		if (!fallback) throw new Error("no fallback");
		const before = planTranslate(workspace, engines, retry);
		expect(before).toMatchObject({ jobs: 1, refusedBefore: [RAW] });

		workspace.saveConfig({ ...workspace.config, fallback: { ...fallback, model: "gpt-6-luna" } });
		const after = planTranslate(workspace, engines, retry);
		expect(after.revision).not.toBe(before.revision);
		expect(after.estimateUsd).toBeLessThan(before.estimateUsd);
		expect(() => prepareRun(workspace, engines, { ...retry, confirmed: before.revision })).toThrow(
			PlanChanged,
		);
	});

	test("Fable 4: the pair check is a run with live spend; pause holds its next call and resume sends it", async () => {
		const held: { controller: RunController | null; pausing: boolean } = {
			controller: null,
			pausing: true,
		};
		// Pause is pressed during the first content check, before any pair is checked.
		const { engines, fake } = fakeEngines("zh", (request) => {
			if (request.json === NOTES_SCHEMA && held.pausing) {
				held.pausing = false;
				held.controller?.pause();
			}
			return reply("zh", request);
		});
		const checks = () => fake.calls.filter((c) => c.json === SAME_SCHEMA).length;
		const workspace = open(await importedNovel());
		const running = prepareRun(workspace, engines, {
			command: "align",
			overrides: [],
			reset: false,
		}).run({
			endOnPause: () => false,
			warn: () => {},
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		await until(() => held.controller?.snapshot().state.kind === "paused");
		const paused = held.controller?.snapshot();
		expect(paused).toMatchObject({ total: 1, inFlight: 1 });
		expect(checks()).toBe(0);
		// The content check is paid for, and shows.
		expect(paused?.spentUsd).toBeGreaterThan(0);

		held.controller?.resume();
		const { outcome, lines } = await running;
		expect(outcome).toMatchObject({ kind: "finished", snapshot: { done: 1 } });
		expect(checks()).toBe(1);
		expect(lines.at(-1)).toBe(`Translation starts at raw chapter ${HUMAN + 1}.`);
		expect(workspace.store.listRuns().at(-1)).toMatchObject({
			command: "align",
			outcome: "finished",
		});
		expect(workspace.store.getAlignment().at(-1)?.method).toBe("verified");
	});

	test("Fable 4: a budget the pair check cannot fit pauses it before any call, with the pairing saved", async () => {
		const { engines, fake } = fakeEngines("zh");
		const workspace = open(await importedNovel());
		workspace.saveConfig({ ...workspace.config, budgetUsd: 0 });
		const override = { raw: { from: 2, to: 3 }, human: { from: 2, to: 2 } };
		const { outcome } = await prepareRun(workspace, engines, {
			command: "align",
			overrides: [override],
			reset: false,
		}).run(quietHooks());
		expect(outcome).toMatchObject({ kind: "paused", reason: { kind: "budget" } });
		expect(fake.calls).toHaveLength(0);
		expect(workspace.store.getAlignment()).toContainEqual(expect.objectContaining(override));
	});

	test("Fable 2: the learn plan lists the cheap and the translate model with the calls learn makes on each", async () => {
		const { engines, fake } = fakeEngines("zh");
		const workspace = open(await importedNovel());
		const { config } = workspace;
		const plan = planLearn(workspace, HOLDOUT);
		expect(plan.models.map((m) => [m.role, m.choice.model])).toEqual([
			["cheap", config.cheap.model],
			["translate", config.translate.model],
		]);
		for (const m of plan.models) expect(m.estimateUsd).toBeGreaterThan(0);
		expect(plan.estimateUsd).toBeCloseTo(plan.models.reduce((sum, m) => sum + m.estimateUsd, 0));
		// Planning sends and saves nothing.
		expect(fake.calls).toHaveLength(0);
		expect(workspace.store.getMeta("holdout_raw_from")).toBeNull();

		await prepareRun(workspace, engines, { command: "learn", holdout: HOLDOUT }).run(quietHooks());
		const callsOn = (model: string) => fake.calls.filter((c) => c.model === model).length;
		expect(plan.models.map((m) => m.calls)).toEqual([
			callsOn(config.cheap.model),
			callsOn(config.translate.model),
		]);
	});

	test("Fable 3: a learn plan that moves the holdout counts the translated chapters it sets aside, and their price", async () => {
		// A style guide that, like a real model's, depends on the pairs it was shown.
		const { engines } = fakeEngines("zh", (request) => {
			const answer = reply("zh", request);
			if (request.json !== STYLE_SCHEMA || answer.kind !== "ok") return answer;
			const style: { styleGuide: string } = JSON.parse(answer.text);
			const shown = request.body.match(/## Chapter \d+/g)?.join(", ") ?? "";
			return {
				kind: "ok",
				text: JSON.stringify({ ...style, styleGuide: `${style.styleGuide} ${shown}` }),
			};
		});
		const workspace = open(await learnedNovel(engines));
		await prepareRun(workspace, engines, translateRequest()).run(quietHooks());
		const translated = RAW - HUMAN;
		expect(planLearn(workspace, HOLDOUT).holdoutChange).toBeNull();
		expect(planLearn(workspace, null).holdoutChange).toBeNull();

		const moved = planLearn(workspace, HOLDOUT + 1).holdoutChange;
		expect(moved?.chapters).toBe(translated);
		// The translate plan after that learn buys exactly those chapters again, at that price.
		await rebuildWith(workspace, engines, HOLDOUT + 1);
		const after = planTranslate(workspace, engines, translateRequest());
		expect(after).toMatchObject({ jobs: translated, retranslated: translated, restamped: 0 });
		expect(moved?.estimateUsd).toBeGreaterThan(0);
		expect(moved?.estimateUsd).toBeCloseTo(after.estimateUsd, 2);
	});
});

// `tsuzuki learn --holdout <n>` then `tsuzuki prepass`.
async function rebuildWith(workspace: Workspace, engines: EngineProvider, holdout: number) {
	await prepareRun(workspace, engines, { command: "learn", holdout }).run(quietHooks());
	await prepareRun(workspace, engines, { command: "prepass", range: null }).run(quietHooks());
}

describe("round 6", () => {
	// Flushes until `done` holds, failing after many rounds.
	async function until(done: () => boolean) {
		for (let i = 0; i < 500; i++) {
			if (done()) return;
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		throw new Error("condition not reached");
	}

	const withoutOpenAi =
		(engines: EngineProvider): EngineProvider =>
		(id) =>
			id === "openai-api" ? unavailable(id) : engines(id);

	// Saves chapter RAW as refused by the primary, so a retry may go to the fallback alone.
	async function refusedByPrimary(workspace: Workspace, engines: EngineProvider) {
		await prepareRun(workspace, engines, translateRequest()).run(quietHooks());
		const saved = workspace.store.latestTranslation(RAW, "translate");
		if (!saved) throw new Error(`chapter ${RAW} was not translated`);
		const { id: _, ...row } = saved;
		workspace.store.saveTranslation(
			{ ...row, status: "refused", refusedBy: ["claude-api"], unasked: [], detail: "no" },
			[],
		);
	}

	test("U69: the plan routes each chapter through the usable engines, and the revision follows them", async () => {
		const workspace = open(await learnedNovel());
		const { engines } = fakeEngines("zh");
		const { translate, fallback } = workspace.config;
		if (!fallback) throw new Error("no fallback");
		const both = planTranslate(workspace, engines, translateRequest());
		expect(both.routes).toEqual([{ route: [translate, fallback], chapters: RAW - HUMAN }]);
		const alone = planTranslate(workspace, withoutOpenAi(engines), translateRequest());
		expect(alone.routes).toEqual([{ route: [translate], chapters: RAW - HUMAN }]);
		// A configured fallback becoming usable changes what runs, so a start confirmed before is refused.
		expect(both.revision).not.toBe(alone.revision);
		expect(() =>
			prepareRun(workspace, engines, { ...translateRequest(), confirmed: alone.revision }),
		).toThrow(PlanChanged);
	});

	test("U69: a fallback-only dry run names the fallback's model, the one it calls", async () => {
		const novel = await learnedNovel();
		const workspace = open(novel);
		const { engines } = fakeEngines("zh");
		await refusedByPrimary(workspace, engines);
		const plan = planTranslate(workspace, engines, { ...translateRequest(), retryRefused: true });
		const { fallback } = workspace.config;
		if (!fallback) throw new Error("no fallback");
		expect(plan.routes).toEqual([{ route: [fallback], chapters: 1 }]);

		const dry = await tsuzuki(
			["translate", "-C", novel, "--dry-run", "--retry-refused", "--from", `${RAW}`],
			engines,
		);
		expect(dry.code).toBe(0);
		const [summary] = dry.stdout.split("\n");
		expect(summary).toContain("gpt-6.2-sol");
		expect(summary).not.toContain(workspace.config.translate.model);
	});

	const withoutClaude =
		(engines: EngineProvider): EngineProvider =>
		(id) =>
			id === "claude-api" ? unavailable(id) : engines(id);
	const translateCalls = (fake: { calls: { purpose: string; model: string }[] }, gpt: boolean) =>
		fake.calls.filter((c) => c.purpose === "translate" && c.model.startsWith("gpt-") === gpt)
			.length;

	test("U68: with only the fallback usable, Start sends what the plan names and needs no primary", async () => {
		const workspace = open(await learnedNovel());
		const { engines, fake } = fakeEngines("zh");
		const { fallback } = workspace.config;
		if (!fallback) throw new Error("no fallback");
		const only = withoutClaude(engines);
		const plan = planTranslate(workspace, only, translateRequest());
		expect(plan.routes).toEqual([{ route: [fallback], chapters: RAW - HUMAN }]);
		expect(plan.noEngine).toBeNull();
		const { outcome } = await prepareRun(workspace, only, {
			...translateRequest(),
			confirmed: plan.revision,
		}).run(quietHooks());
		expect(outcome.kind).toBe("finished");
		expect([translateCalls(fake, false), translateCalls(fake, true)]).toEqual([0, RAW - HUMAN]);
	});

	test("U68: a stop while the fallback waited, then the primary removed: a plain rerun calls the fallback once", async () => {
		const held: { controller: RunController | null } = { controller: null };
		const first = HUMAN + 1;
		const { engines, fake } = fakeEngines("zh", (request) => {
			const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(request.body)?.[1] ?? 0);
			if (request.purpose !== "translate" || n !== first) return reply("zh", request);
			if (request.model.startsWith("gpt-")) return reply("zh", request);
			held.controller?.stop();
			return { kind: "refusal" };
		});
		const workspace = open(await learnedNovel());
		const request = { ...translateRequest(), limit: 1 };
		const stopped = await prepareRun(workspace, engines, request).run({
			...quietHooks(),
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		expect(stopped.outcome.kind).toBe("stopped");
		expect([translateCalls(fake, false), translateCalls(fake, true)]).toEqual([1, 0]);

		held.controller = null;
		const only = withoutClaude(engines);
		const plan = planTranslate(workspace, only, request);
		const { outcome } = await prepareRun(workspace, only, {
			...request,
			confirmed: plan.revision,
		}).run(quietHooks());
		expect(outcome.kind).toBe("finished");
		expect([translateCalls(fake, false), translateCalls(fake, true)]).toEqual([1, 1]);
		expect(workspace.store.latestTranslation(first, "translate")?.status).toBe("done");
	});

	test("U69: with no usable engine, the plan and the dry run say so plainly, and Start refuses", async () => {
		const novel = await learnedNovel();
		const workspace = open(novel);
		const plan = planTranslate(workspace, unavailable, translateRequest());
		expect(plan.noEngine).toStartWith("No engine can be used: claude-api is unavailable");
		expect(() => prepareRun(workspace, unavailable, translateRequest())).toThrow(
			"No engine can be used:",
		);
		workspace.close();
		const dry = await tsuzuki(["translate", "-C", novel, "--dry-run"], unavailable);
		expect(dry.code).toBe(0);
		expect(dry.stdout).toContain("No engine can be used: claude-api is unavailable");
		expect(dry.stdout).not.toContain("sent to .");
		expect(dry.stdout).not.toContain("$0.00");
	});

	test("U55: a translate or learn plan reads the learned files before its snapshot", async () => {
		const workspace = open(await learnedNovel());
		let inside = false;
		const reads: boolean[] = [];
		const watched: Workspace = {
			...workspace,
			store: {
				...workspace.store,
				snapshot: (read) => {
					inside = true;
					try {
						return workspace.store.snapshot(read);
					} finally {
						inside = false;
					}
				},
			},
			loadLearned: () => {
				reads.push(inside);
				return workspace.loadLearned();
			},
		};
		planTranslate(watched, fakeEngines("zh").engines, translateRequest());
		planLearn(watched, null);
		expect(reads.length).toBeGreaterThan(0);
		expect(reads.filter((read) => read)).toEqual([]);
	});

	const pairCheck = { command: "align" as const, overrides: [], reset: false };

	test("U70: a pair check confirmed before a settings change is refused, and the plan as it is now runs", async () => {
		const { engines, fake } = fakeEngines("zh");
		const workspace = open(await importedNovel());
		const plan = planAlign(workspace, pairCheck);
		expect(plan).toMatchObject({ choice: workspace.config.cheap, budgetUsd: null, checks: 1 });
		expect(plan.estimateUsd).toBeGreaterThan(0);

		const { cheap } = workspace.config;
		workspace.saveConfig({ ...workspace.config, cheap: { ...cheap, model: "claude-opus-5-5" } });
		expect(() =>
			prepareRun(workspace, engines, { ...pairCheck, confirmed: plan.revision }),
		).toThrow(PlanChanged);
		workspace.saveConfig({ ...workspace.config, cheap, budgetUsd: 5 });
		expect(() =>
			prepareRun(workspace, engines, { ...pairCheck, confirmed: plan.revision }),
		).toThrow(PlanChanged);
		workspace.saveConfig({ ...workspace.config, budgetUsd: null });
		// A pairing fixed by hand since the plan changes the pairs it checks.
		const override = { raw: { from: 2, to: 3 }, human: { from: 2, to: 2 } };
		expect(planAlign(workspace, { ...pairCheck, overrides: [override] }).revision).not.toBe(
			plan.revision,
		);
		expect(fake.calls).toHaveLength(0);

		const { outcome } = await prepareRun(workspace, engines, {
			...pairCheck,
			confirmed: plan.revision,
		}).run(quietHooks());
		expect(outcome.kind).toBe("finished");
		expect(fake.calls.filter((c) => c.json === SAME_SCHEMA)).toHaveLength(1);
	});

	test("an invalid --set throws before any run is recorded, with or without a confirmation", async () => {
		const { engines, fake } = fakeEngines("zh");
		const workspace = open(await importedNovel());
		const runs = workspace.store.listRuns().length;
		const bad = {
			...pairCheck,
			overrides: [{ raw: { from: 999, to: 999 }, human: { from: 1, to: 1 } }],
		};
		const outside = "Override raw:999-999 is outside the";
		expect(() => planAlign(workspace, bad)).toThrow(outside);
		expect(() => prepareRun(workspace, engines, { ...bad, confirmed: "x" })).toThrow(outside);
		// Checked before anything is written (U75): `prepareRun` itself refuses.
		expect(() => prepareRun(workspace, engines, bad)).toThrow(outside);
		expect(workspace.store.listRuns()).toHaveLength(runs);
		expect(fake.calls).toHaveLength(0);
	});

	test("U75: every command refuses a fake-engine folder before it writes anything", async () => {
		const { engines, fake } = fakeEngines("zh");
		const novel = await learnedNovel();
		const workspace = open(novel);
		await prepareRun(workspace, engines, translateRequest()).run(quietHooks());
		const file = join(workspace.paths.chaptersDir, `${String(HUMAN + 1).padStart(4, "0")}.md`);
		expect(existsSync(file)).toBe(true);
		workspace.store.setMeta(FAKE_ENGINE_META_KEY, new Date().toISOString());
		const calls = fake.calls.length;
		const runs = workspace.store.listRuns().length;
		const generation = workspace.store.clearance();
		const alignment = JSON.stringify(workspace.store.getAlignment());
		const configPath = join(novel, "tsuzuki.json");
		const config = readFileSync(configPath, "utf8");
		const override = { raw: { from: 2, to: 3 }, human: { from: 2, to: 2 } };
		const requests: RunRequest[] = [
			{ ...pairCheck, overrides: [override] },
			{
				...pairCheck,
				overrides: [override],
				confirmed: planAlign(workspace, { ...pairCheck, overrides: [override] }).revision,
			},
			translateRequest({ budgetUsd: 42 }),
			{ command: "eval", judge: true, run: { budgetUsd: 42 } },
			{ command: "learn", holdout: HOLDOUT + 1 },
			{ command: "prepass", range: null },
		];
		const saved = process.env.TSUZUKI_ENGINE;
		delete process.env.TSUZUKI_ENGINE;
		try {
			for (const request of requests) {
				await expect(
					(async () => prepareRun(workspace, engines, request).run(quietHooks()))(),
				).rejects.toThrow("This novel folder was used with TSUZUKI_ENGINE=fake");
				// Nothing moved: no pairing, generation, withdrawal, setting, run or call.
				expect({
					command: request.command,
					generation: workspace.store.clearance(),
					alignment: JSON.stringify(workspace.store.getAlignment()),
					file: existsSync(file),
					config: readFileSync(configPath, "utf8"),
					runs: workspace.store.listRuns().length,
					calls: fake.calls.length,
				}).toEqual({
					command: request.command,
					generation,
					alignment,
					file: true,
					config,
					runs,
					calls,
				});
			}
		} finally {
			if (saved !== undefined) process.env.TSUZUKI_ENGINE = saved;
		}
	});

	test("U65: a pair check paused for budget has already withdrawn what the new pairing set aside", async () => {
		const { engines } = fakeEngines("zh");
		const workspace = open(await learnedNovel());
		await prepareRun(workspace, engines, translateRequest()).run(quietHooks());
		const file = join(workspace.paths.chaptersDir, `${String(HUMAN + 1).padStart(4, "0")}.md`);
		expect(existsSync(file)).toBe(true);

		workspace.saveConfig({ ...workspace.config, budgetUsd: 0 });
		const held: { controller: RunController | null } = { controller: null };
		const override = { raw: { from: 2, to: 3 }, human: { from: 2, to: 2 } };
		const running = prepareRun(workspace, engines, {
			...pairCheck,
			overrides: [override],
		}).run({
			endOnPause: () => false,
			warn: () => {},
			attach: (controller) => {
				held.controller = controller;
				return () => {};
			},
		});
		await until(() => held.controller?.snapshot().state.kind === "paused");
		// The new pairing raised the generation: the chapter's file is gone while the check waits.
		expect(existsSync(file)).toBe(false);
		held.controller?.stop();
		expect((await running).outcome.kind).toBe("stopped");
	});
});
