import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staysInside } from "../../../src/core/fs.ts";
import { isNovelId, novelDir, novelIds } from "./library.ts";

let root = "";
let outside = "";

// A library with two novels (one with a CJK name), a plain folder, a hidden novel and a file.
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "tsuzuki-library-"));
	for (const name of ["lotm", "全职高手", "notes", ".hidden"]) mkdirSync(join(root, name));
	for (const name of ["lotm", "全职高手", ".hidden"]) {
		writeFileSync(join(root, name, "tsuzuki.json"), "{}");
	}
	writeFileSync(join(root, "tsuzuki.json"), "{}");
	writeFileSync(join(root, "readme.txt"), "not a novel");
	// A novel outside the library, linked into it, and a novel whose imports/ leads out.
	outside = mkdtempSync(join(tmpdir(), "tsuzuki-outside-"));
	mkdirSync(join(outside, "elsewhere"));
	writeFileSync(join(outside, "elsewhere", "tsuzuki.json"), "{}");
	writeFileSync(join(outside, "secret.json"), "{}");
	symlinkSync(join(outside, "elsewhere"), join(root, "linked"));
	mkdirSync(join(root, "leaky"));
	writeFileSync(join(root, "leaky", "tsuzuki.json"), "{}");
	symlinkSync(outside, join(root, "leaky", "imports"));
	mkdirSync(join(root, "lotm", "learned"));
	symlinkSync(join(outside, "secret.json"), join(root, "lotm", "learned", "glossary.json"));
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

describe("isNovelId", () => {
	test("accepts one safe segment, CJK included", () => {
		for (const id of ["lotm", "全职高手", "전지적 독자 시점", "my-novel_2.v1"]) {
			expect(isNovelId(id)).toBe(true);
		}
	});

	test("refuses paths, dots and empty names", () => {
		for (const id of ["", ".", "..", "../x", "a/b", "a\\b", ".hidden", "-x", " x", "a\0b"]) {
			expect(isNovelId(id)).toBe(false);
		}
	});
});

describe("novelDir", () => {
	test("returns the novel's folder inside the library", () => {
		expect(novelDir("lotm", root)).toBe(join(root, "lotm"));
		expect(novelDir("全职高手", root)).toBe(join(root, "全职高手"));
	});

	test("refuses bad names with a sentence", () => {
		for (const id of ["..", "a/b", ".hidden", ""]) {
			expect(() => novelDir(id, root)).toThrow(/is not a novel folder name/);
		}
	});

	test("refuses a folder without tsuzuki.json, a file and a missing folder", () => {
		for (const id of ["notes", "readme.txt", "missing"]) {
			expect(() => novelDir(id, root)).toThrow(`There is no novel "${id}" in the library folder.`);
		}
	});

	test("refuses a link to a novel outside the library", () => {
		expect(() => novelDir("linked", root)).toThrow(
			`There is no novel "linked" in the library folder.`,
		);
	});

	test("refuses a novel with a link where Tsuzuki keeps its files", () => {
		expect(() => novelDir("leaky", root)).toThrow(/has a link at imports/);
	});
});

describe("novelIds", () => {
	test("lists only novel folders, sorted, and no linked ones", () => {
		expect(novelIds(root)).toEqual(["leaky", "lotm", "全职高手"]);
	});
});

describe("staysInside", () => {
	test("follows links: a linked file or folder that leads out does not stay inside", () => {
		const novel = join(root, "lotm");
		expect(staysInside(novel, join(novel, "tsuzuki.json"))).toBe(true);
		expect(staysInside(novel, join(novel, "learned", "glossary.json"))).toBe(false);
		expect(staysInside(join(root, "leaky"), join(root, "leaky", "imports", "raw"))).toBe(false);
	});

	test("a path not written yet is judged by the folder it would land in", () => {
		const novel = join(root, "lotm");
		expect(staysInside(novel, join(novel, "out", "book.epub"))).toBe(true);
		expect(staysInside(novel, join(novel, "..", "elsewhere.txt"))).toBe(false);
	});
});
