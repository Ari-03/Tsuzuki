// `tsuzuki import`: load the raw novel and/or the human translation.

import { importSides } from "../../app/index.ts";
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
		const { raw, human } = values;
		if (raw === undefined && human === undefined) {
			throw new UsageError("Give --raw <path>, --human <path> or both.");
		}

		return withWorkspace(values, "import", async (workspace) => {
			for (const result of await importSides(workspace, { raw, human }, { minChars })) {
				print(cli, `${result.side}: ${result.chapters} chapters from ${result.path}`);
				for (const skipped of result.skipped) {
					print(cli, `  skipped ${skipped.sourceRef}: ${skipped.reason}`);
				}
			}
			const { store } = workspace;
			const both = store.chapterCount("raw") > 0 && store.chapterCount("human") > 0;
			print(cli, both ? "Next: tsuzuki align" : "Next: import the other side.");
			return 0;
		});
	},
};
