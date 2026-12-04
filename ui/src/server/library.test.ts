import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNovelId, novelDir, novelIds } from "./library.ts";

let root = "";

// A library with two novels (one with a CJK name), a plain folder, a hidden novel and a file.
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "tsuzuki-library-"));
	for (const name of ["lotm", "全职高手", "notes", ".hidden"]) mkdirSync(join(root, name));
	for (const name of ["lotm", "全职高手", ".hidden"]) {
		writeFileSync(join(root, name, "tsuzuki.json"), "{}");
	}
	writeFileSync(join(root, "tsuzuki.json"), "{}");
	writeFileSync(join(root, "readme.txt"), "not a novel");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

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
});

describe("novelIds", () => {
	test("lists only novel folders, sorted", () => {
		expect(novelIds(root)).toEqual(["lotm", "全职高手"]);
	});
});
