// ui/server.ts may take nothing but types from src/ or ui/src/: what it runs
// comes from the built bundle. A value import from source loads a second copy
// of the engines, and the bundle's `instanceof EngineError` misses every real
// provider error (round 6, ACCEPTANCE criterion 21).

import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const UI = resolve(import.meta.dir, "../..");
const SOURCE_DIRS = [join(UI, "..", "src"), join(UI, "src")];

/** The imports of `code` (a file in ui/) that load a module from src/ or ui/src/ at runtime. */
function sourceImports(code: string): string[] {
	// The transpiler drops type-only imports, so only runtime ones are listed.
	return new Bun.Transpiler({ loader: "ts" })
		.scanImports(code)
		.map((entry) => entry.path)
		.filter((path) => {
			const target = resolve(UI, path);
			return SOURCE_DIRS.some((dir) => target === dir || target.startsWith(`${dir}/`));
		});
}

describe("ui/server.ts imports", () => {
	test("take nothing but types from src/ or ui/src/", async () => {
		expect(sourceImports(await Bun.file(join(UI, "server.ts")).text())).toEqual([]);
	});

	test("the check catches a value import from source and lets a type import through", () => {
		const code = [
			'import type { EngineProvider } from "../src/engines/engine.ts";',
			'import type * as Entry from "./src/server.ts";',
			'import { configureRuntime } from "./src/server/runtime.ts";',
			'import { createEngine } from "../src/engines/factory.ts";',
			'import { join } from "node:path";',
			"export const used = [configureRuntime, createEngine, join];",
			"export type Types = [EngineProvider, typeof Entry];",
		].join("\n");
		expect(sourceImports(code)).toEqual(["./src/server/runtime.ts", "../src/engines/factory.ts"]);
	});
});
