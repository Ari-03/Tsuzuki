import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importsDir, MAX_UPLOAD_FILES, saveUpload, sortUpload } from "./uploads.ts";

let dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

/** An empty temp folder standing in for a novel folder. */
function novelFolder(): string {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-upload-"));
	dirs.push(dir);
	return dir;
}

const file = (name: string, text = `text of ${name}`) => new File([text], name);

describe("saveUpload", () => {
	test("a path in a file name is reduced to its base name inside the side's folder", async () => {
		const dir = novelFolder();
		const { path } = await saveUpload(dir, "raw", [file("../../x.txt"), file("a\\b\\y.md")]);
		expect(path).toBe(importsDir(dir, "raw"));
		expect(readdirSync(path).sort()).toEqual(["x.txt", "y.md"]);
		expect(readdirSync(dir)).toEqual(["imports"]);
		expect(existsSync(join(dir, "..", "x.txt"))).toBe(false);
	});

	test("refuses an imports folder that is a link leading out of the novel", async () => {
		const dir = novelFolder();
		const outside = novelFolder();
		symlinkSync(outside, join(dir, "imports"));
		await expect(saveUpload(dir, "raw", [file("1.txt")])).rejects.toThrow(
			/leads outside the novel folder/,
		);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("other file types and hidden files are dropped and reported", async () => {
		const dir = novelFolder();
		const { path, dropped } = await saveUpload(dir, "human", [
			file("1.txt"),
			file("notes.pdf"),
			file(".DS_Store"),
			file("._1.txt"),
			file("2.HTM"),
		]);
		expect(readdirSync(path).sort()).toEqual(["1.txt", "2.HTM"]);
		expect(dropped.map((d) => d.sourceRef)).toEqual(["notes.pdf", ".DS_Store", "._1.txt"]);
		expect(dropped[0]?.reason).toContain(".epub, .txt");
	});

	test("two files with one base name are refused before anything is written", async () => {
		const dir = novelFolder();
		await expect(saveUpload(dir, "raw", [file("a/1.txt"), file("b/1.txt")])).rejects.toThrow(
			/same name \(1\.txt\)/,
		);
		await expect(saveUpload(dir, "raw", [file("Ch.txt"), file("ch.txt")])).rejects.toThrow(
			/same name/,
		);
		expect(existsSync(join(dir, "imports"))).toBe(false);
	});

	test("a second upload replaces the first and leaves no temp folder", async () => {
		const dir = novelFolder();
		await saveUpload(dir, "raw", [file("1.txt"), file("2.txt")]);
		const { path } = await saveUpload(dir, "raw", [file("3.txt", "new")]);
		expect(readdirSync(path)).toEqual(["3.txt"]);
		expect(readFileSync(join(path, "3.txt"), "utf8")).toBe("new");
		expect(readdirSync(join(dir, "imports"))).toEqual(["raw"]);
	});

	test("an EPUB is stored as book.epub and its path is returned", async () => {
		const dir = novelFolder();
		const { path } = await saveUpload(dir, "raw", [file("My Novel 第一卷.EPUB", "zip")]);
		expect(path).toBe(join(importsDir(dir, "raw"), "book.epub"));
		expect(readFileSync(path, "utf8")).toBe("zip");
	});

	test("a failed upload keeps the earlier one", async () => {
		const dir = novelFolder();
		await saveUpload(dir, "raw", [file("1.txt")]);
		await expect(saveUpload(dir, "raw", [file("x.pdf")])).rejects.toThrow(/None of the files/);
		expect(readdirSync(importsDir(dir, "raw"))).toEqual(["1.txt"]);
	});
});

describe("sortUpload", () => {
	test("refuses two EPUBs, and an EPUB mixed with chapter files", () => {
		expect(() => sortUpload("raw", [file("a.epub"), file("b.epub")])).toThrow(/only one \.epub/);
		expect(() => sortUpload("human", [file("a.epub"), file("1.txt")])).toThrow(/not both/);
	});

	test("refuses more files than the limit", () => {
		const many = Array.from({ length: MAX_UPLOAD_FILES + 1 }, (_, i) => file(`${i}.txt`, ""));
		expect(() => sortUpload("raw", many)).toThrow(/at most 20,000/);
	});
});
