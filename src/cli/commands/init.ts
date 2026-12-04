// `tsuzuki init <dir>`: create a novel folder with every default written out,
// with the model blocks of the chosen provider.

import { createNovel, isNovelProvider, isSourceLang } from "../../app/index.ts";
import { type Command, parseFlags, print, UsageError } from "../context.ts";

/** Creates the workspace and writes tsuzuki.json. */
export const init: Command = {
	name: "init",
	summary: "Create a workspace for a novel",
	usage: `Usage: tsuzuki init <dir> --lang zh|ko|ja [--provider claude|openai] [--title <title>] [--author <name>]

Creates <dir> with tsuzuki.json holding every setting, spelled out so you can edit it.

  --lang <zh|ko|ja>   Source language of the raw novel (required)
  --provider <name>   claude (default): Claude models, one retry of a refusal on OpenAI;
                      openai: OpenAI models (gpt-6.2-sol, gpt-6-luna), Claude as fallback
  --title <title>     Book title (default: the folder name)
  --author <name>     Book author`,
	async run(args, cli) {
		const { values, positionals } = parseFlags(
			args,
			{
				title: { type: "string" },
				author: { type: "string" },
				lang: { type: "string" },
				provider: { type: "string" },
			},
			1,
		);
		const dir = positionals[0] ?? values.dir;
		if (!dir) throw new UsageError("init needs a folder: tsuzuki init <dir> --lang zh|ko|ja.");
		const lang = values.lang;
		if (lang === undefined || !isSourceLang(lang)) {
			throw new UsageError("--lang is required and must be zh, ko or ja.");
		}
		const provider = values.provider ?? "claude";
		if (!isNovelProvider(provider)) throw new UsageError("--provider must be claude or openai.");
		const { config } = createNovel(dir, {
			title: values.title ?? null,
			author: values.author ?? null,
			lang,
			provider,
		});
		print(cli, `Created ${config}.`);
		print(cli, `Next: tsuzuki import -C ${dir} --raw <path> --human <path>`);
		return 0;
	},
};
