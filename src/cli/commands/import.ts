// `tsuzuki import`: load the raw novel and/or the human translation.

import type { Side } from "../../core/types.ts";
import { importPath } from "../../ingest/index.ts";
import { type Command, intFlag, parseFlags, print, UsageError, withWorkspace } from "../context.ts";

/** Loads chapters from an EPUB or a folder, replacing that side. */
export const importCommand: Command = {
	name: "import",
	summary: "Load chapters from an EPUB or a folder (raw, human or both)",
	usage: `Usage: tsuzuki import [-C <dir>] [--raw <path>] [--human <path>] [--min-chars <n>]

Loads chapters from an .epub file or a folder of .txt, .md, .html and .htm files.
Importing a side replaces everything imported for that side before. Your files are only read.

  --raw <path>        The raw novel
  --human <path>      The fan translation
  --min-chars <n>     EPUB items with less text than this are skipped (default 200)`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			raw: { type: "string" },
			human: { type: "string" },
			"min-chars": { type: "string" },
		});
		const minChars = intFlag(values["min-chars"], "min-chars", 0);
		const sides: [Side, string][] = [];
		if (values.raw !== undefined) sides.push(["raw", values.raw]);
		if (values.human !== undefined) sides.push(["human", values.human]);
		if (sides.length === 0) throw new UsageError("Give --raw <path>, --human <path> or both.");

		return withWorkspace(values, "import", async ({ store }) => {
			for (const [side, path] of sides) {
				const result = await importPath(path, side, minChars === undefined ? {} : { minChars });
				if (result.chapters.length === 0) {
					throw new Error(`No chapters found in ${path}. Check the path, or lower --min-chars.`);
				}
				store.replaceChapters(side, result.chapters);
				print(cli, `${side}: ${result.chapters.length} chapters from ${path}`);
				for (const skipped of result.skipped) {
					print(cli, `  skipped ${skipped.sourceRef}: ${skipped.reason}`);
				}
			}
			const both = store.chapterCount("raw") > 0 && store.chapterCount("human") > 0;
			print(cli, both ? "Next: tsuzuki align" : "Next: import the other side.");
			return 0;
		});
	},
};
