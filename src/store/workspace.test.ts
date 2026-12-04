import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type Glossary } from "../core/types.ts";
import { initWorkspace, openWorkspace, parseConfig, workspacePaths } from "./index.ts";

let dir: string;
beforeEach(() => {
	dir = join(mkdtempSync(join(tmpdir(), "tsuzuki-ws-")), "novel");
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

const book = { title: "My Novel", author: null, sourceLang: "ko" } as const;

const glossary: Glossary = {
	version: 1,
	sourceLang: "ko",
	entries: [
		{
			source: "철수",
			rendering: "Cheolsu",
			type: "character",
			gender: "male",
			aliases: [],
			status: "locked",
			origin: "human",
			acceptedRenderings: [],
			reading: null,
			allowShort: false,
			chapterCount: 12,
			firstSeen: 1,
			note: null,
			basis: [],
		},
	],
};

test("init then open yields the defaults, and reopening sees saved data", () => {
	const ws = initWorkspace(dir, book);
	expect(ws.config).toEqual({ book, ...DEFAULT_CONFIG });
	for (const folder of [ws.paths.learnedDir, ws.paths.chaptersDir, ws.paths.evalDir]) {
		expect(existsSync(folder)).toBe(true);
	}
	expect(ws.paths.epub).toBe(join(ws.paths.root, "out", "my-novel.epub"));
	expect(JSON.parse(readFileSync(ws.paths.config, "utf8"))).toEqual({ book, ...DEFAULT_CONFIG });
	ws.store.setMeta("holdout_raw_from", "301");
	ws.close();

	const again = openWorkspace(dir);
	expect(again.config).toEqual({ book, ...DEFAULT_CONFIG });
	expect(again.store.getMeta("holdout_raw_from")).toBe("301");
	again.close();
});

test("init refuses an existing workspace; open refuses a missing one", () => {
	initWorkspace(dir, book).close();
	expect(() => initWorkspace(dir, book)).toThrow(/already exists/);
	expect(() => openWorkspace(join(dir, "elsewhere"))).toThrow(/No tsuzuki.json/);
});

test("saveConfig validates, persists and updates paths", () => {
	const ws = initWorkspace(dir, book);
	ws.saveConfig({ ...ws.config, budgetUsd: 60, book: { ...book, title: "続き" } });
	expect(ws.config.budgetUsd).toBe(60);
	expect(ws.paths.epub).toEndWith("続き.epub");
	expect(() => ws.saveConfig({ ...ws.config, budgetUsd: -1 })).toThrow(/budgetUsd/);
	ws.close();
	const again = openWorkspace(dir);
	expect(again.config.budgetUsd).toBe(60);
	again.close();
});

test("loadLearned is null before learn; saveLearned writes only the keys given", () => {
	const ws = initWorkspace(dir, book);
	expect(ws.loadLearned()).toBeNull();

	ws.saveLearned({ styleGuide: "# Style\n\nKeep honorifics." });
	expect(ws.loadLearned()).toBeNull();
	ws.saveLearned({ glossary });
	expect(readFileSync(ws.paths.styleGuide, "utf8")).toBe("# Style\n\nKeep honorifics.");
	expect(readFileSync(ws.paths.glossary, "utf8")).toBe(`${JSON.stringify(glossary, null, 2)}\n`);
	expect(ws.loadLearned()).toEqual({
		glossary,
		styleGuide: "# Style\n\nKeep honorifics.",
		styleBasis: null,
		examples: [],
		voices: [],
		lengthRatio: 3,
	});
	ws.saveLearned({ styleBasis: [{ from: 1, to: 2 }] });
	expect(ws.loadLearned()?.styleBasis).toEqual([{ from: 1, to: 2 }]);

	const examples = [
		{
			rawIndex: 3,
			raw: { from: 3, to: 3 },
			source: "철수가 웃었다.",
			translation: "Cheolsu laughed.",
		},
	];
	ws.saveLearned({ examples, lengthRatio: 2.4 });
	expect(ws.loadLearned()).toMatchObject({ examples, lengthRatio: 2.4, voices: [] });
	ws.close();
});

test("open reports a broken tsuzuki.json", () => {
	initWorkspace(dir, book).close();
	writeFileSync(workspacePaths(dir).config, "{ nope");
	expect(() => openWorkspace(dir)).toThrow(/Cannot read/);
});

test("parseConfig names the bad field", () => {
	const good = { book, ...DEFAULT_CONFIG };
	expect(parseConfig(good)).toEqual(good);
	expect(() => parseConfig({ ...good, translate: { ...good.translate, model: "gpt-9" } })).toThrow(
		/translate\.model "gpt-9" is not a model/,
	);
	expect(() => parseConfig({ ...good, cheap: { ...good.cheap, engine: "openai-api" } })).toThrow(
		/cheap\.model "claude-haiku-5-5" cannot run on engine openai-api/,
	);
	expect(() =>
		parseConfig({ ...good, fallback: { ...good.fallback, engine: "claude-plan" } }),
	).toThrow(/fallback\.model/);
	expect(() => parseConfig({ ...good, budgetUsd: -5 })).toThrow(/budgetUsd must be at least 0/);
	expect(() => parseConfig({ ...good, concurrency: 1.5 })).toThrow(/concurrency/);
	expect(() => parseConfig({ ...good, book: { ...book, sourceLang: "fr" } })).toThrow(
		/book\.sourceLang/,
	);
	expect(() =>
		parseConfig({ ...good, qc: { ...good.qc, paragraphRatio: { min: 2, max: 1 } } }),
	).toThrow(/qc\.paragraphRatio/);
	expect(() => parseConfig({ ...good, context: undefined })).toThrow(/context must be an object/);
	expect(parseConfig({ ...good, fallback: null, budgetUsd: 25 })).toMatchObject({
		fallback: null,
		budgetUsd: 25,
	});
});

test("an exclusive open holds tsuzuki.lock until close; a second one is refused", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const first = openWorkspace(dir, { exclusive: "translate" });
	expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({
		pid: process.pid,
		command: "translate",
	});
	expect(() => openWorkspace(dir, { exclusive: "learn" })).toThrow(
		/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\. Wait for it, or stop it first\.$/,
	);
	const reader = openWorkspace(dir);
	reader.close();
	expect(existsSync(lock)).toBe(true);
	first.close();
	expect(existsSync(lock)).toBe(false);
	openWorkspace(dir, { exclusive: "learn" }).close();
});

test("a lock left by a dead process is taken over", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const dead = Bun.spawnSync(["true"]).pid;
	writeFileSync(lock, JSON.stringify({ pid: dead, command: "translate", startedAt: "x" }));
	const ws = openWorkspace(dir, { exclusive: "prepass" });
	expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({
		pid: process.pid,
		command: "prepass",
	});
	ws.close();
	expect(existsSync(lock)).toBe(false);
});
