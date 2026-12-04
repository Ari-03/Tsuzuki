// exportBook against a chapter blocked after it was translated (U1): notes
// that are not clean win over the translation row, and the EPUB's stamp goes stale.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import { BOOKS, fakeEngines, HUMAN, prepareNovel, RAW, tsuzuki } from "../../tests/e2e/helpers.ts";
import type { Workspace } from "../core/store.ts";
import { openWorkspace } from "../store/index.ts";
import { epubBuild, epubCurrent, exportBook } from "./export.ts";

const { engines } = fakeEngines("zh");
let novel = "";
let cleanup = () => {};

beforeAll(async () => {
	({ novel, cleanup } = await prepareNovel("zh", engines));
	const translated = await tsuzuki(["translate", "-C", novel], engines);
	if (translated.code !== 0) throw new Error(translated.stderr);
});
afterAll(() => cleanup());

async function withWorkspace<T>(fn: (workspace: Workspace) => Promise<T> | T): Promise<T> {
	const workspace = openWorkspace(novel);
	try {
		return await fn(workspace);
	} finally {
		workspace.close();
	}
}

async function spineTexts(path: string): Promise<string[]> {
	const epub = await Epub.from(path, { readonly: true });
	try {
		const spine = await epub.getSpineItems();
		return await Promise.all(spine.map((item) => epub.readItemContents(item.id, "utf-8")));
	} finally {
		epub.discardAndClose();
	}
}

const BLOCKED = HUMAN + 1;
const machineLine = (n: number) => BOOKS.zh.human(n)[0] ?? "";

describe("exportBook after a translated chapter is blocked", () => {
	test("a fresh build is stamped current and holds the translation", async () => {
		await withWorkspace(async (workspace) => {
			const result = await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(result.counts).toEqual({
				human: 0,
				translated: RAW - HUMAN,
				flagged: 0,
				refused: 0,
				blocked: 0,
				pending: 0,
			});
			expect(epubCurrent(workspace.store, workspace.paths.epub)).toBe(true);
			const texts = await spineTexts(workspace.paths.epub);
			expect(texts[0]).toContain(machineLine(BLOCKED));
		});
	});

	test("the block makes the stamp stale, and the rebuild drops the old text", async () => {
		await withWorkspace(async (workspace) => {
			const { store, paths } = workspace;
			store.blockForMinors([{ from: BLOCKED, to: BLOCKED }], "test-refusal", "test-model");
			// The translate row is still `done`, but the built file no longer may be served.
			expect(store.currentTranslation(BLOCKED, "translate")?.status).toBe("done");
			expect(epubCurrent(store, paths.epub)).toBe(false);

			const result = await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(result.counts).toMatchObject({ translated: RAW - HUMAN - 1, blocked: 1 });
			expect(epubCurrent(store, paths.epub)).toBe(true);
			expect(epubBuild(store, paths.epub)?.counts.blocked).toBe(1);

			const texts = await spineTexts(paths.epub);
			expect(texts).toHaveLength(RAW - HUMAN);
			expect(texts[0]).not.toContain(machineLine(BLOCKED));
			expect(texts[0]).not.toContain(BOOKS.zh.title(BLOCKED));
			expect(texts[0]).toContain(`Chapter ${BLOCKED} is not translated`);
			expect(texts[1]).toContain(machineLine(BLOCKED + 1));
			const file = join(paths.chaptersDir, `${String(BLOCKED).padStart(4, "0")}.md`);
			expect(existsSync(file)).toBe(false);
		});
	});

	test("with the fan translation first, a human chapter paired with a blocked raw chapter is withheld", async () => {
		await withWorkspace(async (workspace) => {
			const { store, paths } = workspace;
			store.blockForMinors([{ from: 3, to: 3 }], "test-refusal-3", "test-model");
			const result = await exportBook(workspace, { withHuman: true, epubPath: null });
			expect(result.counts).toMatchObject({ human: HUMAN - 1, blocked: 2 });
			const texts = await spineTexts(paths.epub);
			expect(texts[2]).not.toContain(BOOKS.zh.human(3)[0] ?? "");
			expect(texts[2]).toContain("Chapter 3 is not translated");
			expect(texts[3]).toContain(BOOKS.zh.human(4)[0] ?? "");
		});
	});
});
