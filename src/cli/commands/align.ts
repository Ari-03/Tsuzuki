// `tsuzuki align`: pair raw and human chapters, optionally checked by the cheap model.

import type { AlignmentGroup, ChapterRange } from "../../core/types.ts";
import { type AlignOverride, align, BudgetReached, budgetGuard } from "../../knowledge/index.ts";
import {
	type Command,
	parseFlags,
	print,
	UsageError,
	withWorkspace,
	workspaceEngines,
} from "../context.ts";

const OVERRIDE = /^raw:(\d+)(?:-(\d+))?=human:(\d+)(?:-(\d+))?$/;

/** Parses `raw:112=human:118-119`. */
function parseOverride(text: string): AlignOverride {
	const match = OVERRIDE.exec(text.trim());
	if (!match) throw new UsageError(`--set expects raw:<n>[-<m>]=human:<n>[-<m>], not "${text}".`);
	const [, rawFrom = "", rawTo, humanFrom = "", humanTo] = match;
	return {
		raw: { from: Number(rawFrom), to: Number(rawTo ?? rawFrom) },
		human: { from: Number(humanFrom), to: Number(humanTo ?? humanFrom) },
	};
}

const label = (range: ChapterRange | null) =>
	range === null ? "none" : range.from === range.to ? `${range.from}` : `${range.from}–${range.to}`;

const describe = (g: AlignmentGroup) =>
	`raw ${label(g.raw)} = human ${label(g.human)}  (${g.confidence.toFixed(2)}, ${g.method})`;

/** Pairs raw and human chapters and prints the low-confidence groups. */
export const alignCommand: Command = {
	name: "align",
	summary: "Pair raw and human chapters",
	usage: `Usage: tsuzuki align [-C <dir>] [--verify] [--set raw:<n>=human:<n>[-<m>]]... [--reset] [--show]

Pairs raw and human chapters by length and chapter numbers. Free unless --verify is given.
Groups set by hand or checked by --verify are kept when you run it again.

  --verify            Ask the cheap model whether weak groups and the last group match
                      (stops checking when budgetUsd in tsuzuki.json is reached)
  --set <override>    Set a group by hand, e.g. --set raw:112=human:118-119 (repeatable)
  --reset             Drop the groups set by hand or checked, and start from the automatic pairing
  --show              Print every group`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			verify: { type: "boolean" },
			set: { type: "string", multiple: true },
			reset: { type: "boolean" },
			show: { type: "boolean" },
		});
		const overrides = (values.set ?? []).map(parseOverride);
		return withWorkspace(values, "align", async (workspace) => {
			const { store } = workspace;
			if (store.chapterCount("raw") === 0 || store.chapterCount("human") === 0) {
				throw new Error(
					"Both sides must be imported first. Run `tsuzuki import --raw <path> --human <path>`.",
				);
			}
			const runId = values.verify ? store.startRun("align") : null;
			let result: Awaited<ReturnType<typeof align>>;
			try {
				result = await align(workspace, {
					overrides,
					reset: values.reset ?? false,
					verify:
						runId === null
							? null
							: {
									engines: budgetGuard(
										workspaceEngines(cli, workspace),
										store,
										() => workspace.config.budgetUsd,
									),
									runId,
									signal: new AbortController().signal,
								},
				});
				if (runId !== null) store.endRun(runId, "finished");
			} catch (error) {
				if (runId !== null) store.endRun(runId, "error");
				throw error;
			}
			const { groups, weak, firstUntranslatedRaw, unverified, stoppedBy, skipped } = result;
			const paired = groups.filter((g) => g.raw && g.human).length;
			print(cli, `${groups.length} groups, ${paired} with both sides.`);
			if (values.show) for (const g of groups) print(cli, `  ${describe(g)}`);
			if (weak.length > 0) {
				print(cli, `${weak.length} low-confidence groups (check them, fix with --set):`);
				for (const g of weak) print(cli, `  ${describe(g)}`);
			}
			if (unverified > 0) {
				print(
					cli,
					stoppedBy instanceof BudgetReached
						? `Budget reached: ${unverified} groups were not checked. Raise budgetUsd in tsuzuki.json and run \`tsuzuki align --verify\` again.`
						: `Verifying stopped (${stoppedBy?.message ?? "the clearance changed"}): ${unverified} groups were not checked. Run \`tsuzuki align --verify\` again.`,
				);
			}
			if (skipped > 0) {
				print(
					cli,
					`${skipped} groups were not verified because a chapter is blocked or could not be checked for minors in sexual content.`,
				);
			}
			print(cli, `Translation starts at raw chapter ${firstUntranslatedRaw}.`);
			print(cli, "Next: tsuzuki learn");
			return 0;
		});
	},
};
