// `tsuzuki eval`: translate the holdout blind, then score it against the human version.

import type { ModelChoice } from "../../core/types.ts";
import { holdoutRawIndexes, translateStep, writeEvalReport } from "../../translate/index.ts";
import { type Command, parseFlags, print, requireEngine, withWorkspace } from "../context.ts";
import { reportOutcome, runStep } from "../run-step.ts";
import { applyRunFlags, RUN_FLAGS, RUN_FLAGS_HELP, warnNeedsPrepass } from "./translate.ts";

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
		return withWorkspace(values, "eval", async (workspace) => {
			const { store, config } = workspace;
			if (!workspace.loadLearned()) {
				throw new Error("No glossary yet. Run `tsuzuki learn` first.");
			}
			holdoutRawIndexes(store);
			const { choice, concurrency } = applyRunFlags(workspace, values);
			requireEngine(cli, choice, "translate");
			const fallback = config.fallback;
			const judgeChoice: ModelChoice =
				fallback && cli.engines(fallback.engine).kind === "ready" ? fallback : choice;
			let reportPath: string | null = null;

			const outcome = await runStep(
				(runId, engines) => {
					const step = translateStep(workspace, engines, runId, {
						purpose: "eval",
						range: null,
						limit: null,
						retryFlagged: false,
						choice,
					});
					warnNeedsPrepass(cli, step.needsPrepass);
					return {
						...step,
						finish: async (signal: AbortSignal) => {
							const judge = values.judge ? { engines, choice: judgeChoice, signal } : null;
							const { generation } = step;
							const report = await writeEvalReport(workspace, runId, { choice, judge, generation });
							reportPath = report.reportPath;
						},
					};
				},
				{ cli, workspace, command: "eval", choice, concurrency },
			);
			const code = reportOutcome(cli, "eval", outcome);
			if (reportPath) print(cli, `Report: ${reportPath}`);
			return code;
		});
	},
};
