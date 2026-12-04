// `tsuzuki translate`: translate the raw chapters after the human translation.

import { existsSync } from "node:fs";
import type { Workspace } from "../../core/store.ts";
import type { QcFinding } from "../../core/types.ts";
import {
	buildChapterPrompt,
	buildPrefix,
	contextOf,
	type TranslateStepOptions,
	translateStep,
	withSendableExamples,
} from "../../translate/index.ts";
import {
	type CliContext,
	type Command,
	formatUsd,
	intFlag,
	overrideChoice,
	parseFlags,
	print,
	rangeFlags,
	requireEngine,
	usdFlag,
	warn,
	withWorkspace,
} from "../context.ts";
import { reportOutcome, runStep } from "../run-step.ts";
import { exportBook } from "./export.ts";

/** Flags shared by translate and eval: one-run overrides of the config, and the saved budget. */
export const RUN_FLAGS = {
	engine: { type: "string" },
	model: { type: "string" },
	effort: { type: "string" },
	budget: { type: "string" },
	concurrency: { type: "string" },
} as const;

/** Help lines for RUN_FLAGS. */
export const RUN_FLAGS_HELP = `  --engine <id>       claude-api or openai-api, for this run
  --model <id>        A model from the price table, for this run
  --effort <level>    low, medium, high, xhigh or max, for this run
  --budget <usd>      Cap on the novel's total spend; saved to tsuzuki.json
  --concurrency <n>   Chapters in flight at once, for this run`;

/**
 * Applies RUN_FLAGS: validates the model choice, concurrency and budget, and
 * saves `--budget` to tsuzuki.json because the budget belongs to the novel.
 * A dry run passes `save: false`: it holds no lock and changes nothing.
 */
export function applyRunFlags(
	workspace: Workspace,
	values: {
		engine?: string;
		model?: string;
		effort?: string;
		budget?: string;
		concurrency?: string;
	},
	{ save = true } = {},
) {
	const choice = overrideChoice(workspace.config, values);
	const concurrency = intFlag(values.concurrency, "concurrency") ?? workspace.config.concurrency;
	const budgetUsd = usdFlag(values.budget, "budget");
	if (save && budgetUsd !== undefined) workspace.saveConfig({ ...workspace.config, budgetUsd });
	return { choice, concurrency };
}

/** Prints what a run would do without calling any engine. */
function dryRun(cli: CliContext, workspace: Workspace, options: TranslateStepOptions): number {
	const { store, config } = workspace;
	const step = translateStep(workspace, cli.engines, 0, options);
	warnNeedsPrepass(cli, step.needsPrepass);
	const total = step.jobs.reduce((sum, job) => sum + job.estimateUsd, 0);
	const { choice } = options;
	print(
		cli,
		`Dry run: ${step.jobs.length} chapters to translate with ${choice.engine} · ${choice.model} · ${choice.effort}.`,
	);
	print(
		cli,
		`Estimated cost: ${formatUsd(total)} (a rough estimate; measured costs replace it once chapters finish).`,
	);
	const first = step.jobs[0];
	const saved = workspace.loadLearned();
	const chapter = first ? store.getChapter("raw", first.rawIndex) : null;
	if (!first || !saved || !chapter) return 0;
	const learned = withSendableExamples(store, saved);

	// The same inputs the worker uses for its prompt.
	const { prefix, prefixHash } = buildPrefix(learned, config);
	const previousRow = store.currentTranslation(chapter.index, "translate");
	const retryFindings: QcFinding[] =
		options.retryFlagged && previousRow?.status === "flagged" ? previousRow.findings : [];
	const prompt = buildChapterPrompt({
		prefix,
		prefixHash,
		learned,
		config,
		chapter,
		...contextOf(workspace, chapter.index),
		retryFindings,
	});
	print(cli, `\nPrompt for raw chapter ${chapter.index}:\n`);
	print(cli, "----- prefix (cached) -----");
	print(cli, prompt.prefix);
	print(cli, "----- body -----");
	print(cli, prompt.body);
	return 0;
}

/**
 * Warns, without failing, about pending chapters left out because the prepass
 * has not checked them. Translate and eval never send an unchecked chapter.
 */
export function warnNeedsPrepass(cli: CliContext, needsPrepass: number[]): void {
	if (needsPrepass.length === 0) return;
	warn(
		cli,
		`Warning: ${needsPrepass.length} chapters in range have no prepass notes and were skipped until a successful \`tsuzuki prepass\` checks them: ${needsPrepass.join(", ")}`,
	);
}

/** Translates pending raw chapters, saving each one the moment it finishes. */
export const translateCommand: Command = {
	name: "translate",
	summary: "Translate the raw chapters after the human translation",
	usage: `Usage: tsuzuki translate [-C <dir>] [options]

Translates every pending raw chapter after the human translation. Each chapter is saved the
moment it finishes, to the database and out/chapters/NNNN.md; the EPUB is rebuilt every 25
chapters and when the run pauses, stops or finishes. Run it again to resume.

  --from <n>          First raw chapter
  --to <n>            Last raw chapter
  --limit <n>         At most this many chapters
${RUN_FLAGS_HELP}
  --retry-flagged     Also retranslate chapters QC flagged, telling the model what was wrong
  --dry-run           Print the job count, estimated cost and first prompt; call nothing`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			from: { type: "string" },
			to: { type: "string" },
			limit: { type: "string" },
			...RUN_FLAGS,
			"retry-flagged": { type: "boolean" },
			"dry-run": { type: "boolean" },
		});
		return withWorkspace(values, values["dry-run"] ? null : "translate", async (workspace) => {
			if (!workspace.loadLearned()) {
				throw new Error("No glossary yet. Run `tsuzuki learn` first.");
			}
			const { choice, concurrency } = applyRunFlags(workspace, values, {
				save: !values["dry-run"],
			});
			const options: TranslateStepOptions = {
				purpose: "translate",
				range: rangeFlags(values, workspace.store.chapterCount("raw")),
				limit: intFlag(values.limit, "limit") ?? null,
				retryFlagged: values["retry-flagged"] ?? false,
				choice,
			};
			if (values["dry-run"]) return dryRun(cli, workspace, options);

			requireEngine(cli, choice);
			const outcome = await runStep(
				(runId, engines) => {
					const step = translateStep(workspace, engines, runId, options);
					warnNeedsPrepass(cli, step.needsPrepass);
					return step;
				},
				{
					cli,
					workspace,
					command: "translate",
					choice,
					concurrency,
					rebuildEpub: async () => {
						await exportBook(workspace, { withHuman: false, epubPath: null });
					},
				},
			);
			const code = reportOutcome(cli, "translate", outcome);
			if (existsSync(workspace.paths.epub)) print(cli, `EPUB: ${workspace.paths.epub}`);
			return code;
		});
	},
};
