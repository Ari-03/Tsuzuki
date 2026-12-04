import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./fs.ts";

const root = mkdtempSync(join(tmpdir(), "tsuzuki-fs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("concurrent writes of one path each use their own temp file and leave one whole file", async () => {
	const path = join(root, "out", "book.json");
	const contents = Array.from({ length: 40 }, (_, i) => `write ${i}\n`.repeat(2000));
	await Promise.all(contents.map((content) => writeFileAtomic(path, content)));
	expect(contents).toContain(readFileSync(path, "utf8"));
	expect(readdirSync(join(root, "out"))).toEqual(["book.json"]);
});
