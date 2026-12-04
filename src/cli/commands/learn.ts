// `tsuzuki learn`: glossary, style guide, examples and voices from the aligned pairs.

import { planLearn, prepareRun } from "../../app/index.ts";
import {
	type Command,
	formatUsd,
	intFlag,
	parseFlags,
	print,
	warn,
	withWorkspace,
} from "../context.ts";
import { runPrepared } from "../run-step.ts";

/**
 * Builds learned/ from the aligned pairs before the holdout. `--holdout` is
 * saved to tsuzuki.json; when it moves the split, a warning first says how
 * many translated chapters that sets aside and what buying them again costs.
 */
export const learnCommand: Command = {
	name: "learn",
	summary: "Build the glossary, style guide, examples and voices",
	usage: `Usage: tsuzuki learn [-C <dir>] [--holdout <n>]

Learns from the aligned chapter pairs, leaving out the last <n> pairs for \`tsuzuki eval\`.
Writes learned/glossary.json, style-guide.md, examples.json, voices.json and stats.json.
Shows the status line and accepts the key controls; run it again to resume.

  --holdout <n>       Pairs held out for the eval (default: holdout in tsuzuki.json); saved
                      to tsuzuki.json, so later runs keep the same split. A new split sets
                      aside every translated chapter until translate buys it again`,
	async run(args, cli) {
		const { values } = parseFlags(args, { holdout: { type: "string" } });
		const holdout = intFlag(values.holdout, "holdout", 0) ?? null;
		return withWorkspace(values, "learn", async (workspace) => {
			const prepared = prepareRun(workspace, cli.engines, { command: "learn", holdout });
			const change = planLearn(workspace, holdout).holdoutChange;
			if (change !== null && change.chapters > 0) {
				warn(
					cli,
					`The new holdout sets aside ${change.chapters} translated chapters; translating them again costs up to ${formatUsd(change.estimateUsd)}.`,
				);
			}
			const { code, outcome } = await runPrepared(cli, prepared);
			if (outcome.kind === "finished") print(cli, "Next: tsuzuki prepass");
			return code;
		});
	},
};
