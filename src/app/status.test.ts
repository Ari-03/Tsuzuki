import { afterAll, beforeAll, expect, test } from "bun:test";
import { fakeEngines, prepareNovel, tsuzuki } from "../../tests/e2e/helpers.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { openWorkspace } from "../store/index.ts";
import { statusReport } from "./status.ts";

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
	const workspace = openWorkspace(novel);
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
		const sentence = "2 translated chapters are set aside until translate runs again.";
		expect((await tsuzuki(["status", "-C", novel], engines)).stdout).toContain(sentence);
		const exported = await tsuzuki(["export", "-C", novel], engines);
		expect(exported.code).toBe(1);
		expect(exported.stderr).toContain(
			"2 translated chapters are set aside until translate runs again.",
		);
	} finally {
		workspace.close();
	}
});
