// `tsuzuki prepass`: summary, terms and content flags for each raw chapter.

import { prepareRun } from "../../app/index.ts";
import { type Command, parseFlags, print, rangeFlags, withWorkspace } from "../context.ts";
import { runPrepared } from "../run-step.ts";

/** Writes chapter notes and fixes the glossary for translation. */
export const prepassCommand: Command = {
	name: "prepass",
	summary: "Summaries, terms and content flags for raw chapters",
	usage: `Usage: tsuzuki prepass [-C <dir>] [--from <n>] [--to <n>]

Reads each raw chapter with the cheap model and stores a short summary, its terms and content
flags. New terms join learned/glossary.json as provisional entries when the run finishes.

  --from <n>          First raw chapter (default: holdout start minus context.summaries)
  --to <n>            Last raw chapter (default: the last one)`,
	async run(args, cli) {
		const { values } = parseFlags(args, { from: { type: "string" }, to: { type: "string" } });
		return withWorkspace(values, "prepass", async (workspace) => {
			const range = rangeFlags(values, workspace.store.chapterCount("raw"));
			const prepared = prepareRun(workspace, cli.engines, { command: "prepass", range });
			const { code, outcome } = await runPrepared(cli, prepared);
			if (outcome.kind === "finished") print(cli, "Next: tsuzuki eval, or tsuzuki translate");
			return code;
		});
	},
};
