import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withdrawUnreleased } from "../../../src/app/export.ts";
import type { Workspace } from "../../../src/core/store.ts";
import { initWorkspace } from "../../../src/store/index.ts";
import { importsDir, MAX_UPLOAD_FILES, saveUpload, sortUpload } from "./uploads.ts";

let dirs: string[] = [];
let open: Workspace[] = [];
afterEach(() => {
	for (const workspace of open) workspace.close();
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
	open = [];
});

/** An empty temp folder. */
function tempFolder(): string {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-upload-"));
	dirs.push(dir);
	return dir;
}

/** A new novel folder in a temp folder, open with its database. */
function novel(): Workspace {
	const workspace = initWorkspace(join(tempFolder(), "novel"), {
		title: "Upload",
		author: null,
		sourceLang: "ko",
	});
	open.push(workspace);
	return workspace;
}

const file = (name: string, text = `text of ${name}`) => new File([text], name);

// The upload records in `workspace`, as paths inside the novel folder.
const uploads = (workspace: Workspace) =>
	workspace.store
		.managedFiles()
		.filter((f) => f.kind === "upload")
		.map((f) => f.path);

describe("saveUpload", () => {
	test("a path in a file name is reduced to its base name inside the side's folder", async () => {
		const workspace = novel();
		const dir = workspace.paths.root;
		const { path } = await saveUpload(workspace, "raw", [file("../../x.txt"), file("a\\b\\y.md")]);
		expect(path).toBe(importsDir(dir, "raw"));
		expect(readdirSync(path).sort()).toEqual(["x.txt", "y.md"]);
		expect(readdirSync(join(dir, "imports"))).toEqual(["raw"]);
		expect(existsSync(join(dir, "..", "x.txt"))).toBe(false);
	});

	test("every uploaded file is recorded as an upload, and nothing else is", async () => {
		const workspace = novel();
		await saveUpload(workspace, "raw", [file("1.txt"), file("2.txt")]);
		expect(uploads(workspace)).toEqual([
			join("imports", "raw", "1.txt"),
			join("imports", "raw", "2.txt"),
		]);
		expect(workspace.store.managedFiles().map((f) => f.kind)).toEqual(["upload", "upload"]);
	});

	test("refuses an imports folder that is a link leading out of the novel", async () => {
		const workspace = novel();
		const outside = tempFolder();
		symlinkSync(outside, join(workspace.paths.root, "imports"));
		await expect(saveUpload(workspace, "raw", [file("1.txt")])).rejects.toThrow(
			/leads outside the novel folder/,
		);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("other file types and hidden files are dropped and reported", async () => {
		const workspace = novel();
		const { path, dropped } = await saveUpload(workspace, "human", [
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
		const workspace = novel();
		const dir = workspace.paths.root;
		await expect(saveUpload(workspace, "raw", [file("a/1.txt"), file("b/1.txt")])).rejects.toThrow(
			/same name/,
		);
		await expect(saveUpload(workspace, "raw", [file("Ch.txt"), file("ch.txt")])).rejects.toThrow(
			/same name/,
		);
		expect(existsSync(join(dir, "imports"))).toBe(false);
	});

	test("a second upload replaces the files of the first and leaves no staging file", async () => {
		const workspace = novel();
		await saveUpload(workspace, "raw", [file("1.txt"), file("2.txt")]);
		const { path } = await saveUpload(workspace, "raw", [file("3.txt", "new")]);
		expect(readdirSync(path)).toEqual(["3.txt"]);
		expect(readFileSync(join(path, "3.txt"), "utf8")).toBe("new");
		expect(readdirSync(join(workspace.paths.root, "imports"))).toEqual(["raw"]);
		expect(uploads(workspace)).toEqual([join("imports", "raw", "3.txt")]);
	});

	test("a file the owner put in imports/raw survives a new upload", async () => {
		const workspace = novel();
		const raw = importsDir(workspace.paths.root, "raw");
		await saveUpload(workspace, "raw", [file("1.txt")]);
		writeFileSync(join(raw, "notes.pdf"), "the owner's notes");
		mkdirSync(join(raw, "drafts"));
		writeFileSync(join(raw, "drafts", "2.txt"), "a draft");
		await saveUpload(workspace, "raw", [file("book.epub", "zip")]);
		expect(readdirSync(raw).sort()).toEqual(["book.epub", "drafts", "notes.pdf"]);
		expect(readFileSync(join(raw, "notes.pdf"), "utf8")).toBe("the owner's notes");
		expect(readFileSync(join(raw, "drafts", "2.txt"), "utf8")).toBe("a draft");
	});

	test("a chapter file the owner put in imports/raw is kept, and a folder upload is refused", async () => {
		const workspace = novel();
		const raw = importsDir(workspace.paths.root, "raw");
		await saveUpload(workspace, "raw", [file("1.txt")]);
		writeFileSync(join(raw, "extra.txt"), "the owner's chapter");
		// The importer reads every chapter file in the folder, so this one would be imported too.
		await expect(saveUpload(workspace, "raw", [file("2.txt")])).rejects.toThrow(
			/Tsuzuki did not save there \(extra\.txt\)\. Move them out/,
		);
		expect(readdirSync(raw).sort()).toEqual(["1.txt", "extra.txt"]);
		expect(readFileSync(join(raw, "extra.txt"), "utf8")).toBe("the owner's chapter");
	});

	test("an upload never writes over a file of the same name that the owner put there", async () => {
		const workspace = novel();
		const raw = importsDir(workspace.paths.root, "raw");
		mkdirSync(raw, { recursive: true });
		writeFileSync(join(raw, "book.epub"), "the owner's book");
		await expect(saveUpload(workspace, "raw", [file("novel.epub", "zip")])).rejects.toThrow(
			/book\.epub/,
		);
		expect(readFileSync(join(raw, "book.epub"), "utf8")).toBe("the owner's book");
		expect(uploads(workspace)).toEqual([]);
	});

	test("U62: an EPUB the owner put in place of an uploaded one survives the next upload", async () => {
		const workspace = novel();
		const raw = importsDir(workspace.paths.root, "raw");
		await saveUpload(workspace, "raw", [file("book.epub", "zip")]);
		writeFileSync(join(raw, "book.epub"), "the owner's book");
		await saveUpload(workspace, "raw", [file("1.txt")]);
		expect(readFileSync(join(raw, "book.epub"), "utf8")).toBe("the owner's book");
		expect(uploads(workspace)).toEqual([join("imports", "raw", "1.txt")]);
	});

	test("U62: a manuscript the owner put in place of an uploaded chapter is never written over", async () => {
		const workspace = novel();
		const raw = importsDir(workspace.paths.root, "raw");
		await saveUpload(workspace, "raw", [file("1.txt"), file("2.txt")]);
		writeFileSync(join(raw, "1.txt"), "the owner's manuscript");
		for (const name of ["1.txt", "3.txt"]) {
			await expect(saveUpload(workspace, "raw", [file(name)])).rejects.toThrow(
				/Tsuzuki did not save there \(1\.txt\)/,
			);
		}
		expect(readdirSync(raw).sort()).toEqual(["1.txt", "2.txt"]);
		expect(readFileSync(join(raw, "1.txt"), "utf8")).toBe("the owner's manuscript");
	});

	test("withdrawal keeps uploads: they are the owner's imported source", async () => {
		const workspace = novel();
		const { path } = await saveUpload(workspace, "raw", [file("1.txt")]);
		await withdrawUnreleased(workspace);
		expect(readdirSync(path)).toEqual(["1.txt"]);
		expect(uploads(workspace)).toEqual([join("imports", "raw", "1.txt")]);
	});

	test("an EPUB is stored as book.epub and its path is returned", async () => {
		const workspace = novel();
		const { path } = await saveUpload(workspace, "raw", [file("My Novel 第一卷.EPUB", "zip")]);
		expect(path).toBe(join(importsDir(workspace.paths.root, "raw"), "book.epub"));
		expect(readFileSync(path, "utf8")).toBe("zip");
	});

	test("a failed upload keeps the earlier one", async () => {
		const workspace = novel();
		await saveUpload(workspace, "raw", [file("1.txt")]);
		await expect(saveUpload(workspace, "raw", [file("x.pdf")])).rejects.toThrow(
			/None of the files/,
		);
		expect(readdirSync(importsDir(workspace.paths.root, "raw"))).toEqual(["1.txt"]);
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
