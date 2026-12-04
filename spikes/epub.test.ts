// Spike: proves @storyteller-platform/epub can create, read, modify and re-read
// an EPUB 3 under bun. Kept as a regression test for the dependency.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Epub, type ManifestItem, MemoryAdapter } from "@storyteller-platform/epub";

const xhtml = (title: string, body: string, lang: string) => `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}" lang="${lang}">
  <head><title>${title}</title></head>
  <body><h1>${title}</h1>${body}</body>
</html>`;

const chapter = (n: number): ManifestItem => ({
	id: `ch${n}`,
	href: `text/ch${n}.xhtml`,
	mediaType: "application/xhtml+xml",
});

test("create, save, read, append a chapter, read again", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tsuzuki-epub-"));
	const path = join(dir, "book.epub");
	try {
		const created = await Epub.create(path, {
			title: "続きのテスト",
			language: new Intl.Locale("ja"),
			identifier: randomUUID(),
		});
		await created.addManifestItem(
			chapter(1),
			xhtml("第一章", "<p><ruby>強敵<rt>とも</rt></ruby>よ。</p><p>二段落目。</p>", "ja"),
			"utf-8",
		);
		await created.addSpineItem("ch1");
		await created.saveAndClose();

		const reopened = await Epub.from(path);
		expect(await reopened.getTitle()).toBe("続きのテスト");
		const spine = await reopened.getSpineItems();
		expect(spine.map((item) => item.id)).toEqual(["ch1"]);
		const raw = await reopened.readItemContents("ch1", "utf-8");
		expect(raw).toContain("<rt>とも</rt>");
		expect(await reopened.readXhtmlItemContents("ch1", "text")).toContain("二段落目");

		await reopened.addManifestItem(chapter(2), xhtml("Chapter 2", "<p>Hello.</p>", "en"), "utf-8");
		await reopened.addSpineItem("ch2");
		await reopened.saveAndClose();

		const final = await Epub.from(path);
		expect((await final.getSpineItems()).map((item) => item.href)).toEqual([
			"text/ch1.xhtml",
			"text/ch2.xhtml",
		]);
		expect(await final.readItemContents("ch2", "utf-8")).toContain("Hello.");
		await final.discardAndClose();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an EPUB 2 is rejected by from() and readable after upgrade() to a copy", async () => {
	const fixture = join(import.meta.dir, "../tests/fixtures/epub2-ko.epub");
	const before = await readFile(fixture);
	const dir = await mkdtemp(join(tmpdir(), "tsuzuki-epub-"));
	try {
		expect(Epub.from(fixture)).rejects.toThrow("EPUB 3");

		const upgraded = await Epub.upgrade(fixture, { outputPath: join(dir, "v3.epub") });
		expect(await upgraded.getTitle()).toBe("회귀자의 시험");
		expect((await upgraded.getSpineItems()).map((item) => item.href)).toEqual([
			"c1.html",
			"c2.html",
		]);
		expect(await upgraded.readXhtmlItemContents("c1", "text")).toContain("철수가 검을 들었다.");
		await upgraded.saveAndClose();

		// The in-memory adapter reads without unpacking to disk.
		const inMemory = await Epub.using(MemoryAdapter).from(join(dir, "v3.epub"));
		expect(await inMemory.readItemContents("c2", "utf-8")).toContain("영희는 웃었다.");
		await inMemory.discardAndClose();

		// The owner's file must be untouched.
		expect((await readFile(fixture)).equals(before)).toBe(true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
