import { afterAll, describe, expect, test } from "bun:test";
import {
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
import { readInside, staysInside, writeFileAtomic } from "./fs.ts";

const root = mkdtempSync(join(tmpdir(), "tsuzuki-fs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("concurrent writes of one path each use their own temp file and leave one whole file", async () => {
	const path = join(root, "out", "book.json");
	const contents = Array.from({ length: 40 }, (_, i) => `write ${i}\n`.repeat(2000));
	await Promise.all(contents.map((content) => writeFileAtomic(path, content)));
	expect(contents).toContain(readFileSync(path, "utf8"));
	expect(readdirSync(join(root, "out"))).toEqual(["book.json"]);
});

describe("readInside", () => {
	const novel = join(root, "novel");
	mkdirSync(join(novel, "learned"), { recursive: true });
	writeFileSync(join(novel, "learned", "guide.md"), "inside");
	writeFileSync(join(root, "secret.txt"), "outside");
	symlinkSync(join(root, "secret.txt"), join(novel, "learned", "out.md"));
	symlinkSync(join(novel, "learned", "guide.md"), join(novel, "in.md"));
	symlinkSync(join(root, "missing.txt"), join(novel, "dangling.md"));

	test("reads a file inside, and a link whose target stays inside", () => {
		expect(readInside(novel, join(novel, "learned", "guide.md"))?.toString()).toBe("inside");
		expect(readInside(novel, join(novel, "in.md"))?.toString()).toBe("inside");
	});

	test("is null for nothing there, a dangling link, or a folder", () => {
		expect(readInside(novel, join(novel, "nope.md"))).toBeNull();
		expect(readInside(novel, join(novel, "dangling.md"))).toBeNull();
		expect(readInside(novel, join(novel, "learned"))).toBeNull();
	});

	test("throws a plain sentence, without the file's text, for a link that leads out", () => {
		expect(() => readInside(novel, join(novel, "learned", "out.md"))).toThrow(
			/learned\/out\.md is a link that leads out of the novel folder/,
		);
		expect(() => readInside(novel, join(novel, "learned", "out.md"))).not.toThrow(/outside/);
		expect(() => readInside(novel, join(root, "secret.txt"))).toThrow(/leads out of/);
	});

	test("staysInside agrees", () => {
		expect(staysInside(novel, join(novel, "in.md"))).toBe(true);
		expect(staysInside(novel, join(novel, "learned", "out.md"))).toBe(false);
		expect(staysInside(novel, join(novel, "learned", "new.md"))).toBe(true);
	});
});
