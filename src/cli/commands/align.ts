// `tsuzuki align`: pair raw and human chapters, optionally checked by the cheap model.

import {
	type AlignOverride,
	alignLines,
	alignNovel,
	describeGroup,
	prepareRun,
} from "../../app/index.ts";
import { type Command, parseFlags, print, UsageError, withWorkspace } from "../context.ts";
import { runPrepared } from "../run-step.ts";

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

/**
 * Pairs raw and human chapters and prints the low-confidence groups. With
 * `--verify` the pair check is a run, with the status line and key controls.
 */
export const alignCommand: Command = {
	name: "align",
	summary: "Pair raw and human chapters",
	usage: `Usage: tsuzuki align [-C <dir>] [--verify] [--set raw:<n>=human:<n>[-<m>]]... [--reset] [--show]

Pairs raw and human chapters by length and chapter numbers. Free unless --verify is given.
Groups set by hand or checked by --verify are kept when you run it again.

  --verify            Ask the cheap model whether weak groups and the last group match.
                      Shows the status line and accepts the key controls; pauses when
                      budgetUsd in tsuzuki.json is reached; run it again to check the rest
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
		const reset = values.reset ?? false;
		return withWorkspace(values, "align", async (workspace) => {
			let code = 0;
			let lines: string[];
			if (values.verify) {
				const prepared = prepareRun(workspace, cli.engines, { command: "align", overrides, reset });
				const ran = await runPrepared(cli, prepared);
				code = ran.code;
				lines = [];
			} else {
				lines = alignLines(await alignNovel(workspace, { overrides, reset }), 0);
			}
			for (const line of lines) print(cli, line);
			if (values.show) {
				for (const g of workspace.store.getAlignment()) print(cli, `  ${describeGroup(g)}`);
			}
			print(cli, "Next: tsuzuki learn");
			return code;
		});
	},
};
