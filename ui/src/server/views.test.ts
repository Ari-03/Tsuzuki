import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "../../../src/core/store.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { createEngine } from "../../../src/engines/factory.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import {
	fakeEngines,
	HOLDOUT,
	HUMAN,
	makeFixtures,
	RAW,
	tsuzuki,
} from "../../../tests/e2e/helpers.ts";
import {
	epubDownload,
	evalReport,
	evalReports,
	exportView,
	learnedView,
	novelSummary,
	pipelineView,
	type StepId,
	settingsView,
} from "./views.ts";

let root = "";
let novel = "";
let cleanup = () => {};
const { engines } = fakeEngines("zh");

beforeAll(async () => {
	const fixtures = await makeFixtures("zh");
	({ root, novel, cleanup } = fixtures);
});
afterAll(() => cleanup());

async function run(...args: string[]) {
	const result = await tsuzuki(args, engines);
	if (result.code !== 0) throw new Error(`tsuzuki ${args[0]}: ${result.stderr}${result.stdout}`);
}

function read<T>(view: (workspace: Workspace) => T): T {
	const workspace = openWorkspace(novel);
	try {
		return view(workspace);
	} finally {
		workspace.close();
	}
}

const pipeline = (provider: EngineProvider = engines) =>
	read((workspace) => pipelineView(workspace, provider));

/** Each step's state, keyed by step. */
const states = (view: ReturnType<typeof pipeline>) =>
	Object.fromEntries(view.steps.map((s) => [s.id, s.state]));

const expectNext = (view: ReturnType<typeof pipeline>, id: StepId) => {
	expect(view.next).toBe(id);
	expect(view.steps.filter((s) => s.state === "next" || s.state === "stale")).toHaveLength(1);
};

// The stages run in order: each test does one more step of the pipeline on the same novel.
describe("pipelineView through the pipeline", () => {
	test("after init: import is next, the rest wait", async () => {
		await run("init", novel, "--lang", "zh", "--title", "Test zh");
		const view = pipeline();
		expectNext(view, "import");
		expect(states(view)).toEqual({
			import: "next",
			align: "waiting",
			learn: "waiting",
			prepass: "waiting",
			eval: "waiting",
			translate: "waiting",
			export: "waiting",
		});
		expect(view.steps[0]?.summary).toBe("Import the raw novel.");
		expect(view.lastRun).toBeNull();
		expect(view.staleReason).toBeNull();
	});

	test("after import: align is next", async () => {
		await run("import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human"));
		const view = pipeline();
		expectNext(view, "align");
		expect(view.numbers.import).toEqual({ raw: RAW, human: HUMAN });
		expect(view.steps[0]?.summary).toBe("13 raw chapters · 10 fan-translated chapters");
	});

	test("after align: learn is next, translation starts after the fan translation", async () => {
		await run("align", "-C", novel);
		const view = pipeline();
		expectNext(view, "learn");
		expect(view.numbers.align).toMatchObject({ pairs: HUMAN, start: HUMAN + 1 });
		expect(states(view).align).toBe("done");
	});

	test("after learn: prepass is next", async () => {
		await run("learn", "-C", novel, "--holdout", String(HOLDOUT));
		const view = pipeline();
		expectNext(view, "prepass");
		expect(states(view).learn).toBe("done");
		expect(view.numbers.learn.heldOut).toBe(HOLDOUT);
		expect(view.numbers.learn.entries).toBeGreaterThan(0);
		expect(view.lastRun).toMatchObject({
			command: "learn",
			outcome: "finished",
			didNotFinish: false,
		});
	});

	test("after prepass: eval is next, before the first translate run", async () => {
		await run("prepass", "-C", novel);
		const view = pipeline();
		expectNext(view, "eval");
		expect(states(view).prepass).toBe("done");
		expect(view.numbers.prepass.ready).toBe(view.numbers.prepass.total);
	});

	test("after eval: translate is next, and the report is readable", async () => {
		await run("eval", "-C", novel);
		const view = pipeline();
		expectNext(view, "translate");
		const reports = read(evalReports);
		expect(reports).toHaveLength(1);
		const [first] = reports;
		if (!first) throw new Error("no report");
		const report = read((w) => evalReport(w, first.runId));
		expect(report.markdown.length).toBeGreaterThan(0);
		expect(report.current).toBe(true);
		expect(report.chapters).toEqual([HUMAN - 1, HUMAN]);
	});

	test("after a partial translate: translate stays next with what is pending", async () => {
		await run("translate", "-C", novel, "--limit", "2");
		const view = pipeline();
		expectNext(view, "translate");
		expect(view.numbers.translate).toMatchObject({ done: 2, pending: RAW - HUMAN - 2 });
		// Translate rebuilds the EPUB as it goes, so it is current.
		expect(states(view).export).toBe("done");
	});

	test("after translate: everything is done and nothing is next", async () => {
		await run("translate", "-C", novel);
		const view = pipeline();
		expect(view.next).toBeNull();
		expect(view.steps.every((s) => s.state === "done")).toBe(true);
		expect(view.numbers.export.current).toBe(true);
		expect(read(exportView)).toMatchObject({
			currency: "current",
			withHuman: false,
			buildable: true,
			contents: {
				withHuman: false,
				counts: { translated: RAW - HUMAN, flagged: 0, refused: 0, blocked: 0, pending: 0 },
			},
		});
		expect(read(epubDownload)).toEqual({ path: read((w) => w.paths.epub) });
	});

	test("a store write that raises the generation makes learn stale and next", () => {
		const workspace = openWorkspace(novel, { exclusive: "test" });
		try {
			workspace.store.setHoldout(HUMAN - 3);
		} finally {
			workspace.close();
		}
		const view = pipeline();
		expectNext(view, "learn");
		const learn = view.steps.find((s) => s.id === "learn");
		expect(learn?.state).toBe("stale");
		expect(view.staleReason).toBeString();
		expect(learn?.summary).toBe(`out of date: ${view.staleReason}`);
		// A stale bundle's learned terms and passages are withheld; only the owner's own terms remain.
		const learned = read(learnedView);
		expect(learned).toMatchObject({ exists: true, current: false, styleGuide: "", examples: [] });
		expect(learned.glossary.every((entry) => entry.origin === "manual")).toBe(true);
		expect(read((w) => w.loadLearned()?.styleGuide)).not.toBe("");
		// The notes were built under the old generation, so the prepass waits for learn.
		expect(states(view).prepass).toBe("waiting");
		// The EPUB was built before the raise: shown as out of date, and not downloadable.
		expect(states(view).export).not.toBe("done");
		expect(read(exportView).currency).toBe("cleared");
		expect(read(epubDownload)).toMatchObject({ status: 409 });
		// An eval report from before the raise keeps its numbers and loses every quoting section.
		const [report] = read(evalReports);
		if (!report) throw new Error("no report");
		const evalDir = read((w) => w.paths.evalDir);
		const quote = "王明 → Ming, a quoted line";
		appendFileSync(
			join(evalDir, `report-${report.runId}.md`),
			`\n## Mistranslations (judge)\n\n### Raw 9\n\n- ${quote}\n\n## Cost\n\n${quote}\n`,
		);
		const stale = read((w) => evalReport(w, report.runId));
		expect(stale).toMatchObject({ current: false, chapters: [] });
		expect(stale.reason).toBeString();
		expect(stale.markdown).toContain("## Cost");
		expect(stale.markdown).toContain("## Chapters");
		expect(stale.markdown).not.toContain(quote);
		expect(stale.markdown).not.toContain("Mistranslations");
		// A report without its stamp (an older Tsuzuki) counts as stale too.
		rmSync(join(evalDir, `report-${report.runId}.json`));
		expect(read((w) => evalReport(w, report.runId)).current).toBe(false);
	});

	test("a missing engine is named with what to set up", () => {
		const view = pipeline((id) => ({ kind: "unavailable", id, reason: "no key" }));
		const learn = view.steps.find((s) => s.id === "learn");
		expect(learn?.engineProblem).toContain("Engine claude-api is unavailable (no key).");
		expect(view.steps.find((s) => s.id === "import")?.engineProblem).toBeNull();
	});
});

describe("novelSummary", () => {
	test("a readable novel has its counts", () => {
		const summary = novelSummary("novel", root);
		if (summary.error !== null) throw new Error(summary.error);
		expect(summary).toMatchObject({
			title: "Test zh",
			sourceLang: "zh",
			chapters: { raw: RAW, human: HUMAN },
			translate: { translated: RAW - HUMAN, total: RAW - HUMAN },
			lock: null,
		});
	});

	test("a broken tsuzuki.json comes back as an error, not a throw", () => {
		mkdirSync(join(root, "broken"));
		writeFileSync(join(root, "broken", "tsuzuki.json"), "{ not json");
		const summary = novelSummary("broken", root);
		expect(summary.error).toContain("tsuzuki.json");
	});
});

test("evalReport refuses a run id without a report", () => {
	expect(() => read((w) => evalReport(w, 999))).toThrow("There is no eval report for run 999.");
	expect(() => read((w) => evalReport(w, 1))).toThrow("There is no eval report for run 1.");
});

test("settingsView contains no key and no environment value", () => {
	const secrets = {
		ANTHROPIC_API_KEY: "sk-ant-test-secret-0123456789",
		OPENAI_API_KEY: "sk-openai-test-secret-9876543210",
	};
	const saved = {
		ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
		OPENAI_API_KEY: process.env.OPENAI_API_KEY,
	};
	Object.assign(process.env, secrets);
	try {
		const view = read((w) => settingsView(w, (id) => createEngine(id, process.env, () => {})));
		const text = JSON.stringify(view);
		expect(view.engines.find((e) => e.id === "openai-api")?.available).toBe(true);
		for (const value of Object.values(process.env)) {
			if (value !== undefined && value.length >= 12) expect(text).not.toContain(value);
		}
		expect(view.models).toContain("claude-sonnet-5-5");
		expect(view.bun).toBe(Bun.version);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});
