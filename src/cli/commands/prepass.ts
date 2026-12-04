// `tsuzuki prepass`: summary, terms and content flags for each raw chapter.

import { prepassStep } from "../../knowledge/index.ts";
import {
	type Command,
	parseFlags,
	print,
	rangeFlags,
	requireEngine,
	withWorkspace,
} from "../context.ts";
import { reportOutcome, runStep } from "../run-step.ts";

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
			const { config, store } = workspace;
			if (!workspace.loadLearned()) {
				throw new Error("No glossary yet. Run `tsuzuki learn` first.");
			}
			const range = rangeFlags(values, store.chapterCount("raw"));
			requireEngine(cli, config.cheap, "cheap");
			const outcome = await runStep(
				(runId, engines) => prepassStep(workspace, engines, runId, range),
				{
					cli,
					workspace,
					command: "prepass",
					choice: config.cheap,
					concurrency: config.concurrency,
				},
			);
			const code = reportOutcome(cli, "prepass", outcome);
			if (outcome.kind === "finished") print(cli, "Next: tsuzuki eval, or tsuzuki translate");
			return code;
		});
	},
};
