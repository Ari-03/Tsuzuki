import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import {
	buildEpub,
	chapterFileName,
	htmlToText,
	importPath,
	markdownToXhtml,
	type OutputChapter,
	writeChapterFile,
} from "./index.ts";

const fixtures = join(import.meta.dir, "../../tests/fixtures");
const tempDirs: string[] = [];

// Every test writes only inside directories made here.
async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tsuzuki-ingest-test-"));
	tempDirs.push(dir);
	return dir;
}

afterAll(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const page = (title: string, body: string, extra = "") => `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ja">
<head><title>${title}</title></head><body>${extra}${body}</body></html>`;

describe("htmlToText", () => {
	test("ruby, dropped elements and one paragraph per block", async () => {
		const html = await readFile(join(fixtures, "ingest/ja/001.html"), "utf-8");
		const { title, text } = htmlToText(html);
		expect(title).toBe("第一話　強敵[とも]");
		expect(text).toBe(
			[
				"第一話　強敵[とも]",
				"「強敵[とも]よ」と彼は言った。",
				"空は 青かった。",
				"一行目",
				"二行目",
			].join("\n\n"),
		);
		expect(text).not.toContain("drop me");
		expect(text).not.toContain("margin");
		expect(text).not.toContain("(");
	});

	test("falls back to <title>, then null", () => {
		expect(htmlToText("<html><head><title> T </title></head><body><p>x</p></body></html>")).toEqual(
			{ title: "T", text: "x" },
		);
		expect(htmlToText("<p>a</p><nav><p>toc</p></nav><p>b</p>")).toEqual({
			title: null,
			text: "a\n\nb",
		});
	});

	test("multi-part ruby pairs each base with its reading", () => {
		expect(htmlToText("<p><ruby>強<rt>きょう</rt>敵<rt>てき</rt></ruby></p>").text).toBe(
			"強[きょう]敵[てき]",
		);
	});
});

describe("folder import", () => {
	test("zh fixture: numeric order, indexes, titles, stable sha256, skipped files", async () => {
		const result = await importPath(join(fixtures, "ingest/zh"), "raw");
		expect(result.chapters.map((c) => c.sourceRef)).toEqual(["1.txt", "2.txt", "10.txt"]);
		expect(result.chapters.map((c) => c.index)).toEqual([1, 2, 3]);
		expect(result.chapters.map((c) => c.side)).toEqual(["raw", "raw", "raw"]);
		expect(result.chapters.map((c) => c.title)).toEqual(["第一章 开始", "第二章 雨夜", "10"]);
		const [first, second, third] = result.chapters;
		expect(first?.text).toBe("林风推开了门。\n\n外面下着大雨。");
		// No blank lines: split on single newlines.
		expect(second?.text).toBe("林风走进雨里。\n\n王明月在桥上等他。");
		expect(third?.text.split("\n\n")).toHaveLength(2);
		expect(first?.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(result.skipped).toEqual([
			{ sourceRef: "notes.pdf", reason: "unsupported file type .pdf" },
		]);

		const again = await importPath(join(fixtures, "ingest/zh"), "raw");
		expect(again.chapters.map((c) => c.sha256)).toEqual(result.chapters.map((c) => c.sha256));
	});

	test("ja html fixture: title from the heading, not repeated in the text", async () => {
		const result = await importPath(join(fixtures, "ingest/ja"), "raw");
		expect(result.chapters).toHaveLength(1);
		expect(result.chapters[0]?.title).toBe("第一話　強敵[とも]");
		expect(result.chapters[0]?.text.startsWith("「強敵[とも]よ」")).toBe(true);
	});
});

describe("EPUB import", () => {
	test("EPUB 2 fixture: 2 Korean chapters in spine order, fixture untouched", async () => {
		const fixture = join(fixtures, "epub2-ko.epub");
		const before = await readFile(fixture);
		const result = await importPath(fixture, "raw", { minChars: 1 });
		expect(result.title).toBe("회귀자의 시험");
		expect(result.chapters.map((c) => [c.index, c.title, c.sourceRef])).toEqual([
			[1, "1화", "c1.html"],
			[2, "2화", "c2.html"],
		]);
		expect(result.chapters[0]?.text).toBe("철수가 검을 들었다.\n\n영희는 웃었다.");
		expect((await readFile(fixture)).equals(before)).toBe(true);
	});

	test("EPUB 3 with a cover and nav in the spine imports only the real chapters", async () => {
		const dir = await tempDir();
		const path = join(dir, "book.epub");
		const epub = await Epub.create(path, {
			title: "続きのテスト",
			language: new Intl.Locale("ja"),
			identifier: randomUUID(),
			creators: [{ name: "作者" }],
		});
		const item = (id: string, properties?: string[]) => ({
			id,
			href: `${id}.xhtml`,
			mediaType: "application/xhtml+xml",
			...(properties ? { properties } : {}),
		});
		const long = (n: number) => `<p>${"彼は静かに歩いた。".repeat(30)}</p>`.repeat(n);
		await epub.addManifestItem(item("cover"), page("表紙", "<h1>続きのテスト</h1>"), "utf-8");
		await epub.addManifestItem(
			item("nav", ["nav"]),
			page(
				"目次",
				`<nav epub:type="toc"><ol><li><a href="ch1.xhtml">${long(1)}</a></li></ol></nav>`,
			),
			"utf-8",
		);
		await epub.addManifestItem(item("ch1"), page("x", `<h1>第一話</h1>${long(2)}`), "utf-8");
		await epub.addManifestItem(item("ch2"), page("x", `<h1>第二話</h1>${long(1)}`), "utf-8");
		for (const id of ["cover", "nav", "ch1", "ch2"]) await epub.addSpineItem(id);
		await epub.saveAndClose();
		const before = await readFile(path);

		const result = await importPath(path, "raw");
		expect(result.author).toBe("作者");
		expect(result.chapters.map((c) => [c.index, c.title, c.sourceRef])).toEqual([
			[1, "第一話", "ch1.xhtml"],
			[2, "第二話", "ch2.xhtml"],
		]);
		expect(result.skipped.map((s) => s.sourceRef)).toEqual(["cover.xhtml", "nav.xhtml"]);
		expect(result.skipped[1]?.reason).toBe("navigation document");
		expect((await readFile(path)).equals(before)).toBe(true);
	});
});

describe("output", () => {
	const chapters: OutputChapter[] = [
		{
			index: 1,
			title: "Chapter 1",
			markdown: "# Chapter 1\n\nHe *ran*.\n\n---\n\nThen **stopped**.",
		},
		{
			index: 2,
			title: `Tom & "Jerry" <2>`,
			markdown: `# Tom & "Jerry" <2>\n\nShe said "a < b & c" and 'left'.`,
		},
	];

	test("markdownToXhtml renders the subset and escapes text", () => {
		expect(markdownToXhtml(chapters[0]?.markdown ?? "")).toBe(
			"<h1>Chapter 1</h1>\n<p>He <em>ran</em>.</p>\n<hr/>\n<p>Then <strong>stopped</strong>.</p>",
		);
		expect(markdownToXhtml("***both*** and **a *b* c**")).toBe(
			"<p><em><strong>both</strong></em> and <strong>a <em>b</em> c</strong></p>",
		);
		expect(markdownToXhtml("1 < 2 & 3 > 2")).toBe("<p>1 &lt; 2 &amp; 3 &gt; 2</p>");
	});

	test("buildEpub reopens with chapters in order, escaped text and a nav", async () => {
		const dir = await tempDir();
		const path = join(dir, "out", "book.epub");
		await buildEpub(path, { title: "Book & Co", author: "Someone" }, chapters);

		const epub = await Epub.from(path);
		try {
			expect(await epub.getTitle()).toBe("Book & Co");
			expect((await epub.getLanguage())?.toString()).toBe("en");
			const spine = await epub.getSpineItems();
			expect(spine.map((s) => s.href)).toEqual(["text/0001.xhtml", "text/0002.xhtml"]);
			const second = await epub.readItemContents("ch0002", "utf-8");
			expect(second).toContain("She said &quot;a &lt; b &amp; c&quot; and &apos;left&apos;.");
			expect(htmlToText(second).text).toContain(`She said "a < b & c" and 'left'.`);
			const nav = await epub.readItemContents("nav", "utf-8");
			expect(nav).toContain("Chapter 1");
			expect(nav).toContain("Tom &amp; &quot;Jerry&quot; &lt;2&gt;");
		} finally {
			epub.discardAndClose();
		}
		expect(await readdir(join(dir, "out"))).toEqual(["book.epub"]);
	});

	test("buildEpub over an existing file replaces it", async () => {
		const dir = await tempDir();
		const path = join(dir, "book.epub");
		await writeFile(path, "not an epub");
		await buildEpub(path, { title: "Old", author: null }, chapters);
		await buildEpub(path, { title: "New", author: null }, [
			{ index: 3, title: "Only", markdown: "# Only\n\nText." },
		]);
		const epub = await Epub.from(path);
		try {
			expect(await epub.getTitle()).toBe("New");
			expect((await epub.getSpineItems()).map((s) => s.id)).toEqual(["ch0001"]);
		} finally {
			epub.discardAndClose();
		}
	});

	test("chapter file names pad to max(4, digits of total)", async () => {
		expect(chapterFileName(7, 180)).toBe("0007.md");
		expect(chapterFileName(7, 12000)).toBe("00007.md");
		const dir = await tempDir();
		const path = await writeChapterFile(
			join(dir, "chapters"),
			{ index: 7, title: "T", markdown: "# T" },
			180,
		);
		expect(path).toBe(join(dir, "chapters", "0007.md"));
		expect(await readFile(path, "utf-8")).toBe("# T\n");
		expect(await readdir(join(dir, "chapters"))).toEqual(["0007.md"]);
	});
});
