// `tsuzuki translate`: translate the raw chapters after the human translation.

import {
	InvalidOverride,
	needsPrepassWarning,
	planTranslate,
	prepareRun,
	type RunOverrides,
	type TranslatePlan,
	type TranslateRequest,
} from "../../app/index.ts";
import type { ModelChoice } from "../../core/types.ts";
import {
	type CliContext,
	type Command,
	formatUsd,
	intFlag,
	parseFlags,
	print,
	rangeFlags,
	UsageError,
	usdFlag,
	warn,
	withWorkspace,
} from "../context.ts";
import { runPrepared } from "../run-step.ts";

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

/** RUN_FLAGS as a run's overrides. Bad numbers are usage errors here; the model choice is checked by the run. */
export function runOverrides(values: {
	engine?: string;
	model?: string;
	effort?: string;
	budget?: string;
	concurrency?: string;
}): RunOverrides {
	return {
		engine: values.engine,
		model: values.model,
		effort: values.effort,
		budgetUsd: usdFlag(values.budget, "budget"),
		concurrency: intFlag(values.concurrency, "concurrency"),
	};
}

/** Calls `fn`, turning a refused `--engine`, `--model` or `--effort` into a usage error. */
export function asUsage<T>(fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		if (!(error instanceof InvalidOverride)) throw error;
		throw new UsageError(`Invalid --engine, --model or --effort: ${error.detail}.`);
	}
}

const modelOf = (choice: ModelChoice) => `${choice.engine} · ${choice.model} · ${choice.effort}`;

// One route of the plan: its first model, then each one asked after a refusal.
const routeText = (route: ModelChoice[]) =>
	route
		.map((choice, i) => (i === 0 ? modelOf(choice) : `on a refusal ${modelOf(choice)}`))
		.join(", then ");

/**
 * Prints what a run would do without calling any engine: the chapters it
 * sends and the models each is sent to (`plan.routes`, the engines usable
 * now), those it records as blocked without a call, the estimate, and the
 * budget it runs under. When no engine can be used it says so (`noEngine`)
 * in place of the models and the estimate, which would name nothing and
 * price nothing (U69).
 */
function printDryRun(cli: CliContext, plan: TranslatePlan): number {
	const warning = needsPrepassWarning(plan.needsPrepass);
	if (warning !== null) warn(cli, warning);
	const [only] = plan.routes;
	if (plan.noEngine !== null) {
		print(cli, `Dry run: ${plan.jobs} chapters to translate.`);
		print(cli, plan.noEngine);
		return 0;
	}
	print(
		cli,
		plan.routes.length === 1 && only
			? `Dry run: ${plan.jobs} chapters to translate, sent to ${routeText(only.route)}.`
			: `Dry run: ${plan.jobs} chapters to translate.`,
	);
	if (plan.routes.length > 1) {
		for (const { route, chapters } of plan.routes) {
			print(cli, `  ${chapters} sent to ${routeText(route)}.`);
		}
	}
	if (plan.blocked > 0) {
		const one = plan.blocked === 1;
		print(
			cli,
			`${plan.blocked} ${one ? "chapter is" : "chapters are"} recorded as blocked at no cost: the content check blocks ${one ? "it" : "them"}, so nothing is sent.`,
		);
	}
	print(
		cli,
		`Estimated cost: ${formatUsd(plan.estimateUsd)} (a rough estimate; measured costs replace it once chapters finish).`,
	);
	print(
		cli,
		plan.budgetUsd === null
			? "Budget: none, so this run can spend without a cap."
			: `Budget: ${formatUsd(plan.budgetUsd)} on this novel's total spend; the run pauses when it is reached.`,
	);
	if (plan.restamped + plan.retranslated > 0) {
		print(
			cli,
			`Set aside since the last clearance change: ${plan.restamped} chapters are kept as they are, free; ${plan.retranslated} are translated again.`,
		);
	}
	if (plan.refusedBefore.length > 0) {
		print(
			cli,
			`Refused before: ${plan.refusedBefore.join(", ")}. Each goes only to an engine that has not refused it.`,
		);
	}
	if (!plan.prompt) return 0;
	print(cli, `\nPrompt for raw chapter ${plan.prompt.rawIndex}:\n`);
	print(cli, "----- prefix (cached) -----");
	print(cli, plan.prompt.prefix);
	print(cli, "----- body -----");
	print(cli, plan.prompt.body);
	return 0;
}

/** Translates pending raw chapters, saving each one the moment it finishes. */
export const translateCommand: Command = {
	name: "translate",
	summary: "Translate the raw chapters after the human translation",
	usage: `Usage: tsuzuki translate [-C <dir>] [options]

Translates every pending raw chapter after the human translation. Each chapter is saved the
moment it finishes, to the database and out/chapters/NNNN.md; the EPUB is rebuilt every 25
chapters and when the run pauses, stops or finishes, with the human chapters first when the
last export asked for --with-human. Run it again to resume: a chapter whose run stopped after
the translate engine refused it and before the fallback answered goes to the fallback alone.

  --from <n>          First raw chapter
  --to <n>            Last raw chapter
  --limit <n>         At most this many chapters
${RUN_FLAGS_HELP}
  --retry-flagged     Also retranslate chapters QC flagged, telling the model what was wrong
  --retry-refused     Also send refused chapters again, only to the translate or fallback
                      engine that has not refused them yet. Never a chapter blocked for minors
  --dry-run           Print the job count, estimated cost and first prompt; call nothing`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			from: { type: "string" },
			to: { type: "string" },
			limit: { type: "string" },
			...RUN_FLAGS,
			"retry-flagged": { type: "boolean" },
			"retry-refused": { type: "boolean" },
			"dry-run": { type: "boolean" },
		});
		const dryRun = values["dry-run"] ?? false;
		const run = runOverrides(values);
		return withWorkspace(values, dryRun ? null : "translate", async (workspace) => {
			const request: TranslateRequest = {
				command: "translate",
				range: rangeFlags(values, workspace.store.chapterCount("raw")),
				limit: intFlag(values.limit, "limit") ?? null,
				retryFlagged: values["retry-flagged"] ?? false,
				retryRefused: values["retry-refused"] ?? false,
				run,
			};
			if (dryRun) {
				return printDryRun(
					cli,
					asUsage(() => planTranslate(workspace, cli.engines, request)),
				);
			}
			const prepared = asUsage(() => prepareRun(workspace, cli.engines, request));
			return (await runPrepared(cli, prepared)).code;
		});
	},
};
