// `tsuzuki eval`: translate the holdout blind, then score it against the human version.

import { prepareRun } from "../../app/index.ts";
import { type Command, parseFlags, withWorkspace } from "../context.ts";
import { runPrepared } from "../run-step.ts";
import { asUsage, RUN_FLAGS, RUN_FLAGS_HELP, runOverrides } from "./translate.ts";

/** Translates the holdout through the translate pipeline and writes eval/report-<runId>.md. */
export const evalCommand: Command = {
	name: "eval",
	summary: "Translate the holdout chapters blind and score them",
	usage: `Usage: tsuzuki eval [-C <dir>] [options]

Translates the held-out chapters without showing the model the human version, then writes
eval/report-<runId>.md (cost, QC, glossary, length and chrF scores) and eval/<runId>/NNNN.md
with both versions side by side. Run it again with another --model to compare.

${RUN_FLAGS_HELP}
  --judge             Also ask a judge model to score each chapter (costs money)`,
	async run(args, cli) {
		const { values } = parseFlags(args, { ...RUN_FLAGS, judge: { type: "boolean" } });
		const run = runOverrides(values);
		return withWorkspace(values, "eval", async (workspace) => {
			const prepared = asUsage(() =>
				prepareRun(workspace, cli.engines, { command: "eval", judge: values.judge ?? false, run }),
			);
			return (await runPrepared(cli, prepared)).code;
		});
	},
};
