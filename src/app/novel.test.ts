import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeEngines, HUMAN, makeFixtures, RAW } from "../../tests/e2e/helpers.ts";
import type { Workspace } from "../core/store.ts";
import { DEFAULT_CONFIG } from "../core/types.ts";
import { openWorkspace } from "../store/index.ts";
import { alignNovel, createNovel, importSides, PROVIDERS } from "./novel.ts";

const fixtures = join(import.meta.dir, "../../tests/fixtures/ingest");

let cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups) cleanup();
	cleanups = [];
});

/** A temp folder removed after the test. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-app-novel-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Opens `dir` holding its lock, closed after the test. */
function open(dir: string): Workspace {
	const workspace = openWorkspace(dir, { exclusive: "test" });
	cleanups.unshift(() => workspace.close());
	return workspace;
}

/** A zh novel with the test book's raw and human sides imported. */
async function importedNovel(): Promise<Workspace> {
	const book = await makeFixtures("zh");
	cleanups.push(book.cleanup);
	createNovel(book.novel, { title: "Test", author: null, lang: "zh", provider: "claude" });
	const workspace = open(book.novel);
	await importSides(workspace, { raw: join(book.root, "raw"), human: join(book.root, "human") });
	return workspace;
}

describe("createNovel", () => {
	test("writes the provider's model blocks, and the folder name as the default title", () => {
		const root = tempDir();
		for (const provider of ["claude", "openai"] as const) {
			const paths = createNovel(join(root, provider), {
				title: null,
				author: "Someone",
				lang: "ko",
				provider,
			});
			const config: unknown = JSON.parse(readFileSync(paths.config, "utf8"));
			expect(config).toEqual({
				...DEFAULT_CONFIG,
				book: { title: provider, author: "Someone", sourceLang: "ko" },
				...PROVIDERS[provider],
			});
		}
		expect(PROVIDERS.openai.translate.engine).toBe("openai-api");
		expect(PROVIDERS.claude.translate).toEqual(DEFAULT_CONFIG.translate);
	});

	test("refuses a folder that already has a tsuzuki.json, leaving it unchanged", () => {
		const dir = join(tempDir(), "novel");
		const paths = createNovel(dir, {
			title: "First",
			author: null,
			lang: "zh",
			provider: "claude",
		});
		const before = readFileSync(paths.config, "utf8");
		expect(() =>
			createNovel(dir, { title: "Second", author: null, lang: "ja", provider: "openai" }),
		).toThrow("already has a tsuzuki.json");
		expect(readFileSync(paths.config, "utf8")).toBe(before);
	});
});

describe("importSides", () => {
	test("returns the count, first and last titles and skipped items of each side", async () => {
		const dir = join(tempDir(), "novel");
		createNovel(dir, { title: "T", author: null, lang: "zh", provider: "claude" });
		const workspace = open(dir);
		const results = await importSides(workspace, {
			human: join(fixtures, "ja"),
			raw: join(fixtures, "zh"),
		});
		expect(results).toEqual([
			{
				side: "raw",
				path: join(fixtures, "zh"),
				chapters: 3,
				first: "第一章 开始",
				last: "10",
				skipped: [{ sourceRef: "notes.pdf", reason: "unsupported file type .pdf" }],
			},
			{
				side: "human",
				path: join(fixtures, "ja"),
				chapters: 1,
				// A fan chapter's title shows only once its raw pair is checked (H7).
				first: null,
				last: null,
				skipped: [],
			},
		]);
		expect(workspace.store.chapterCount("raw")).toBe(3);
		expect(workspace.store.chapterCount("human")).toBe(1);
	});

	test("U24: a first raw chapter whose text is blocked gives no title", async () => {
		const dir = join(tempDir(), "novel");
		createNovel(dir, { title: "T", author: null, lang: "zh", provider: "claude" });
		const workspace = open(dir);
		await importSides(workspace, { raw: join(fixtures, "zh") });
		workspace.store.blockForMinors([{ from: 1, to: 1 }], "refused-prompt", "test-model");
		const [raw] = await importSides(workspace, { raw: join(fixtures, "zh") });
		expect(raw).toMatchObject({ side: "raw", chapters: 3, first: null, last: "10" });
		expect(JSON.stringify(raw)).not.toContain("第一章");
	});

	test("an empty folder throws the No chapters found sentence and replaces no side", async () => {
		const root = tempDir();
		const empty = join(root, "empty");
		mkdirSync(empty);
		const dir = join(root, "novel");
		createNovel(dir, { title: "T", author: null, lang: "zh", provider: "claude" });
		const workspace = open(dir);
		await expect(
			importSides(workspace, { raw: join(fixtures, "zh"), human: empty }),
		).rejects.toThrow(`No chapters found in ${empty}. Check the path, or lower --min-chars.`);
		expect(workspace.store.chapterCount("raw")).toBe(0);
		expect(workspace.store.chapterCount("human")).toBe(0);
	});
});

describe("alignNovel", () => {
	test("refuses before both sides are imported", async () => {
		const dir = join(tempDir(), "novel");
		createNovel(dir, { title: "T", author: null, lang: "zh", provider: "claude" });
		const workspace = open(dir);
		await importSides(workspace, { raw: join(fixtures, "zh") });
		const { engines } = fakeEngines("zh");
		await expect(
			alignNovel(workspace, engines, { overrides: [], reset: false, verify: false }),
		).rejects.toThrow("Both sides must be imported first.");
	});

	test("an override marks its group manual and is kept when aligning again", async () => {
		const workspace = await importedNovel();
		const { fake, engines } = fakeEngines("zh");
		const override = { raw: { from: 2, to: 3 }, human: { from: 2, to: 2 } };
		const result = await alignNovel(workspace, engines, {
			overrides: [override],
			reset: false,
			verify: false,
		});
		const manual = result.groups.filter((g) => g.method === "manual");
		expect(manual).toEqual([expect.objectContaining(override)]);
		const again = await alignNovel(workspace, engines, {
			overrides: [],
			reset: false,
			verify: false,
		});
		expect(again.groups.filter((g) => g.method === "manual")).toEqual(manual);
		expect(fake.calls).toHaveLength(0);
		expect(workspace.store.listRuns()).toEqual([]);
	});

	test("verify opens a run row, checks through the engine, and closes it finished", async () => {
		const workspace = await importedNovel();
		const { fake, engines } = fakeEngines("zh");
		const result = await alignNovel(workspace, engines, {
			overrides: [],
			reset: false,
			verify: true,
		});
		expect(fake.calls.length).toBeGreaterThan(0);
		expect(result.groups.some((g) => g.method === "verified")).toBe(true);
		expect(result.groups.filter((g) => g.raw && g.human)).toHaveLength(HUMAN);
		expect(result.firstUntranslatedRaw).toBe(HUMAN + 1);
		expect(workspace.store.chapterCount("raw")).toBe(RAW);
		expect(workspace.store.listRuns()).toEqual([
			expect.objectContaining({ command: "align", outcome: "finished" }),
		]);
	});

	test("an aborted verify rejects, keeps the saved alignment and closes the run as error", async () => {
		const workspace = await importedNovel();
		const { engines } = fakeEngines("zh");
		const controller = new AbortController();
		controller.abort();
		await expect(
			alignNovel(workspace, engines, {
				overrides: [],
				reset: false,
				verify: true,
				signal: controller.signal,
			}),
		).rejects.toThrow("aborted");
		expect(workspace.store.getAlignment().length).toBeGreaterThan(0);
		expect(workspace.store.listRuns()).toEqual([
			expect.objectContaining({ command: "align", outcome: "error" }),
		]);
	});
});
