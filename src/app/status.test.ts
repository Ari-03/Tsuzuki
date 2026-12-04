import { afterAll, beforeAll, expect, test } from "bun:test";
import { fakeEngines, prepareNovel, tsuzuki } from "../../tests/e2e/helpers.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { openWorkspace } from "../store/index.ts";
import { setAsideChapters, statusReport } from "./status.ts";

let novel: string;
let cleanup = () => {};
let engines: EngineProvider;

beforeAll(async () => {
	const fake = fakeEngines("ko");
	engines = fake.engines;
	const fixtures = await prepareNovel("ko", engines);
	novel = fixtures.novel;
	cleanup = fixtures.cleanup;
	const translated = await tsuzuki(["translate", "-C", novel, "--limit", "2"], engines);
	expect(translated.code).toBe(0);
});
afterAll(() => cleanup());

test("the report equals what status --json prints", async () => {
	const printed = await tsuzuki(["status", "-C", novel, "--json"], engines);
	expect(printed.code).toBe(0);
	const workspace = openWorkspace(novel);
	try {
		const report = statusReport(workspace, engines);
		expect(report.chapters.translate.done).toBe(2);
		expect(report.spend.rows.length).toBeGreaterThan(0);
		expect(report.lastRun).toMatchObject({ command: "translate", outcome: "finished" });
		expect(printed.stdout).toBe(`${JSON.stringify(report, null, 2)}\n`);
	} finally {
		workspace.close();
	}
});

test("an unavailable engine is reported with its reason", () => {
	const workspace = openWorkspace(novel);
	try {
		const report = statusReport(workspace, (id) =>
			id === "openai-api" ? { kind: "unavailable", id, reason: "no key" } : engines(id),
		);
		expect(report.engines).toContainEqual({ id: "openai-api", available: false, reason: "no key" });
	} finally {
		workspace.close();
	}
});

test("translated rows that are no longer released are set aside, and pending again", async () => {
	const workspace = openWorkspace(novel, { exclusive: "test" });
	try {
		const before = statusReport(workspace, engines).chapters.translate;
		expect(before).toMatchObject({ done: 2, setAside: 0 });
		workspace.store.blockForMinors([{ from: 12, to: 12 }], "refused-prompt", "test-model");
		const after = statusReport(workspace, engines);
		expect(after.chapters.translate).toMatchObject({
			done: 0,
			flagged: 0,
			setAside: 2,
			pending: before.pending + 2,
		});
	} finally {
		workspace.close();
	}
	const sentence = "2 translated chapters are set aside until translate runs again.";
	expect((await tsuzuki(["status", "-C", novel], engines)).stdout).toContain(sentence);
	const exported = await tsuzuki(["export", "-C", novel], engines);
	expect(exported.code).toBe(1);
	expect(exported.stderr).toContain(sentence);
});

test("U48: a stale row outside the translate range, such as one fan text covers now, is not set aside", () => {
	const workspace = openWorkspace(novel, { exclusive: "test" });
	try {
		const before = setAsideChapters(workspace.store);
		const saved = workspace.store.latestTranslation(11, "translate");
		if (!saved) throw new Error("chapter 11 was not translated");
		const { id: _, ...row } = saved;
		// Raw chapter 1 has fan text, so translate never acts on it: a stale row there stays stale.
		workspace.store.saveTranslation({ ...row, rawIndex: 1, generation: 0 }, []);
		expect(workspace.store.translationInfo(1, "translate")?.released).toBe(false);
		expect(setAsideChapters(workspace.store)).toEqual(before);
		expect(statusReport(workspace, engines).chapters.translate.setAside).toBe(before.length);
	} finally {
		workspace.close();
	}
});

test("U61: a stale row before the translate range is not counted as done", () => {
	const workspace = openWorkspace(novel, { exclusive: "test" });
	try {
		const before = statusReport(workspace, engines).chapters.translate;
		const saved = workspace.store.latestTranslation(11, "translate");
		if (saved?.status !== "done" && saved?.status !== "flagged") throw new Error("no text");
		const { id: _, ...row } = saved;
		workspace.store.saveTranslation({ ...row, rawIndex: 2, status: "done", generation: 0 }, []);
		expect(statusReport(workspace, engines).chapters.translate).toMatchObject({
			done: before.done,
			flagged: before.flagged,
		});
	} finally {
		workspace.close();
	}
});

test("Fable 5: needsAttention counts the flagged and refused chapters in the translate range", () => {
	const workspace = openWorkspace(novel, { exclusive: "test" });
	try {
		const { store } = workspace;
		const saved = store.latestTranslation(11, "translate");
		if (!saved) throw new Error("chapter 11 was not translated");
		const { id: _, ...row } = saved;
		const start = statusReport(workspace, engines).chapters.translateRange.from;
		const before = statusReport(workspace, engines).chapters.translate;
		// A refused chapter in range needs the owner; one before the range does not.
		const refused = {
			...row,
			status: "refused" as const,
			refusedBy: ["claude-api" as const],
			unasked: [],
			detail: "no",
			generation: store.clearance(),
		};
		store.saveTranslation({ ...refused, rawIndex: start + 5 }, []);
		store.saveTranslation({ ...refused, rawIndex: 3 }, []);
		const after = statusReport(workspace, engines).chapters.translate;
		expect(after.needsAttention).toBe(before.needsAttention + 1);
		const report = statusReport(workspace, engines);
		const inRange = [...report.flagged, ...report.refused].filter((i) => i >= start);
		expect(after.needsAttention).toBe(inRange.length);
	} finally {
		workspace.close();
	}
});
