import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLibrary } from "./ui.ts";

let library = "";
let novel = "";

beforeAll(() => {
	library = mkdtempSync(join(tmpdir(), "tsuzuki-ui-"));
	novel = join(library, "lotm");
	mkdirSync(novel);
	writeFileSync(join(novel, "tsuzuki.json"), "{}");
});

afterAll(() => rmSync(library, { recursive: true, force: true }));

describe("resolveLibrary", () => {
	test("--novels wins, resolved against the current folder", () => {
		expect(resolveLibrary({ novels: "lotm", dir: "elsewhere" }, library)).toEqual({
			library: novel,
			novel: null,
		});
	});

	test("-C names a novel: its parent is the library and it opens first", () => {
		expect(resolveLibrary({ dir: "lotm" }, library)).toEqual({ library, novel: "lotm" });
	});

	test("in a novel folder: the parent is the library and this novel opens", () => {
		expect(resolveLibrary({}, novel)).toEqual({ library, novel: "lotm" });
	});

	test("in a folder that is not a novel: it is the library", () => {
		expect(resolveLibrary({}, library)).toEqual({ library, novel: null });
	});
});
