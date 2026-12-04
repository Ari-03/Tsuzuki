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
