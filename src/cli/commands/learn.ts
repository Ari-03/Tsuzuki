// `tsuzuki learn`: glossary, style guide, examples and voices from the aligned pairs.

import { learnStep } from "../../knowledge/index.ts";
import {
	type Command,
	intFlag,
	parseFlags,
	print,
	requireEngine,
	withWorkspace,
} from "../context.ts";
import { reportOutcome, runStep } from "../run-step.ts";

/** Builds learned/ from the aligned pairs before the holdout. */
export const learnCommand: Command = {
	name: "learn",
	summary: "Build the glossary, style guide, examples and voices",
	usage: `Usage: tsuzuki learn [-C <dir>] [--holdout <n>]

Learns from the aligned chapter pairs, leaving out the last <n> pairs for \`tsuzuki eval\`.
Writes learned/glossary.json, style-guide.md, examples.json, voices.json and stats.json.
Shows the status line and accepts the key controls; run it again to resume.

  --holdout <n>       Pairs held out for the eval (default: holdout in tsuzuki.json)`,
	async run(args, cli) {
		const { values } = parseFlags(args, { holdout: { type: "string" } });
		const holdoutFlag = intFlag(values.holdout, "holdout", 0);
		return withWorkspace(values, "learn", async (workspace) => {
			const { config, store } = workspace;
			if (store.getAlignment().length === 0) {
				throw new Error("No alignment yet. Run `tsuzuki align` first.");
			}
			requireEngine(cli, config.cheap);
			requireEngine(cli, config.translate);
			const holdout = holdoutFlag ?? config.holdout;
			// Groups left out because a raw chapter is blocked or unchecked; read after the run,
			// since the step rechecks before every call.
			let skippedSoFar = () => 0;
			const outcome = await runStep(
				(runId, engines) => {
					const step = learnStep(workspace, engines, runId, { holdout });
					skippedSoFar = () => step.skipped;
					return step;
				},
				{
					cli,
					workspace,
					command: "learn",
					choice: config.cheap,
					concurrency: config.concurrency,
				},
			);
			const skipped = skippedSoFar();
			if (skipped > 0) {
				print(
					cli,
					`${skipped} aligned pairs were left out of learning because a chapter is blocked or could not be checked for minors in sexual content.`,
				);
			}
			const code = reportOutcome(cli, "learn", outcome);
			if (outcome.kind === "finished") {
				const learned = workspace.loadLearned();
				print(
					cli,
					`Glossary: ${learned?.glossary.entries.length ?? 0} entries in ${workspace.paths.glossary}.`,
				);
				print(cli, "Next: tsuzuki prepass");
			}
			return code;
		});
	},
};
