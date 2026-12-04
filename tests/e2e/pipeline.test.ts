// The whole pipeline for each source language, through the CLI, on the fake engine.

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import type { SourceLang } from "../../src/core/types.ts";
import { fakeEngines, HUMAN, prepareNovel, RAW, statusJson, tsuzuki } from "./helpers.ts";

const LANGS: SourceLang[] = ["zh", "ko", "ja"];

describe.each(LANGS)("pipeline (%s)", (lang) => {
	test("init → import → align → learn → prepass → translate → export → status", async () => {
		const { engines, fake } = fakeEngines(lang);
		const { novel, cleanup } = await prepareNovel(lang, engines);
		try {
			const translate = await tsuzuki(["translate", "-C", novel], engines);
			expect(translate.code).toBe(0);
			expect(translate.stdout).toContain("translate finished: 3 done");

			const exported = await tsuzuki(["export", "-C", novel], engines);
			expect(exported.code).toBe(0);

			const translated = Array.from({ length: RAW - HUMAN }, (_, i) => HUMAN + 1 + i);
			const files = readdirSync(join(novel, "out", "chapters")).sort();
			expect(files).toEqual(translated.map((n) => `${String(n).padStart(4, "0")}.md`));

			const epubFile = readdirSync(join(novel, "out")).find((f) => f.endsWith(".epub"));
			expect(epubFile).toBeDefined();
			const epub = await Epub.from(join(novel, "out", epubFile ?? ""), { readonly: true });
			try {
				const spine = await epub.getSpineItems();
				const texts = await Promise.all(
					spine.map((item) => epub.readItemContents(item.id, "utf-8")),
				);
				expect(texts).toHaveLength(translated.length);
				translated.forEach((n, i) => {
					expect(texts[i]).toContain(`Chapter ${n}`);
				});
			} finally {
				epub.discardAndClose();
			}

			const status = await statusJson(novel, engines);
			expect(status.spend.totalUsd).toBeGreaterThan(0);
			expect(status.chapters.translate.pending).toBe(0);
			expect(status.chapters.translate.done).toBe(translated.length);
			expect(fake.calls.length).toBeGreaterThan(0);
		} finally {
			cleanup();
		}
	});
});
