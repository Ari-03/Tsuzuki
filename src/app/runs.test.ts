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
import type { EngineProvider } from "../engines/engine.ts";
import { createFakeEngine } from "../engines/fake.ts";
import { NOTES_SCHEMA, STYLE_SCHEMA, VOICES_SCHEMA } from "../knowledge/index.ts";
import { openWorkspace } from "../store/index.ts";
import type { JobOutcome } from "./drive.ts";
import {
	InvalidOverride,
	PlanChanged,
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
		const translate = translateRequest({ budgetUsd: 50 });
		expect(() => prepareRun(workspace, unavailable, translate)).toThrow(unavailableSentence);
		const evalRequest: RunRequest = { command: "eval", judge: false, run: {} };
		expect(() => prepareRun(workspace, unavailable, evalRequest)).toThrow(unavailableSentence);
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
