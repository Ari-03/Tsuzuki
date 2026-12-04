// Round 5 (U51-U53) and 6 (U62, U63): Tsuzuki deletes only files it can prove
// it wrote. A file in a novel folder is deleted through `removeManaged`
// (src/store/managed.ts), which deletes a recorded path only while the file
// there still holds the bytes Tsuzuki published, reached without a link, one
// regular file at a time. Each other
// delete below removes a file its own module just created, or one outside any
// novel folder.

import { expect, test } from "bun:test";
import { findUses, sourceFiles } from "./scan.ts";

const DELETES_ALLOWED = [
	// removeManaged, and writeStaged's own staging file after a failed write.
	"src/store/managed.ts",
	// The novel's lock and its temp names.
	"src/store/workspace.ts",
	// The EPUB writer's staging file, which its caller recorded, when the write throws.
	"src/ingest/output.ts",
	// The importer's copy of an EPUB in the system temp folder.
	"src/ingest/import.ts",
	// Test books in the system temp folder.
	"src/translate/test-book.ts",
	"src/knowledge/test-books.ts",
];

test("only the managed-file helpers delete files in a novel folder", async () => {
	const files = [...sourceFiles("src"), ...sourceFiles("ui/src")].filter(
		(file) => !DELETES_ALLOWED.includes(file),
	);
	expect(await findUses(files, /\b(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\(/)).toEqual([]);
});

test("nothing deletes a folder recursively in a novel folder", async () => {
	const files = [...sourceFiles("src"), ...sourceFiles("ui/src")].filter(
		(file) =>
			![
				"src/ingest/import.ts",
				"src/translate/test-book.ts",
				"src/knowledge/test-books.ts",
			].includes(file),
	);
	expect(await findUses(files, /recursive:\s*true\s*,\s*force/)).toEqual([]);
});
