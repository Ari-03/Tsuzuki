import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLibrary, startServer } from "./ui.ts";

const built = existsSync(join(import.meta.dir, "../../../ui/dist/server/server.js"));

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

describe.skipIf(!built)("startServer", () => {
	test("announces the address the server itself bound", async () => {
		const { url, server } = await startServer(library, 0);
		try {
			expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			expect(url).not.toEndWith(":0");
			expect((await fetch(url)).headers.get("content-type")).toContain("text/html");
		} finally {
			server.kill();
			await server.exited;
		}
	});

	test("a port held by another server is a plain error naming the port and --port", async () => {
		const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
		try {
			await expect(startServer(library, other.port ?? 0)).rejects.toThrow(
				`Port ${other.port} is already in use, maybe by another Tsuzuki. Choose another with --port.`,
			);
		} finally {
			await other.stop(true);
		}
	});
});
