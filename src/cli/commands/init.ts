// `tsuzuki init <dir>`: create a novel folder with every default written out.

import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { SourceLang } from "../../core/types.ts";
import { initWorkspace, workspacePaths } from "../../store/index.ts";
import { type Command, parseFlags, print, UsageError } from "../context.ts";

const LANGS = ["zh", "ko", "ja"] as const satisfies readonly SourceLang[];

const isLang = (value: string): value is SourceLang => LANGS.some((lang) => lang === value);

/** Creates the workspace and writes tsuzuki.json. */
export const init: Command = {
	name: "init",
	summary: "Create a workspace for a novel",
	usage: `Usage: tsuzuki init <dir> --lang zh|ko|ja [--title <title>] [--author <name>]

Creates <dir> with tsuzuki.json holding every setting, spelled out so you can edit it.

  --lang <zh|ko|ja>   Source language of the raw novel (required)
  --title <title>     Book title (default: the folder name)
  --author <name>     Book author`,
	async run(args, cli) {
		const { values, positionals } = parseFlags(
			args,
			{ title: { type: "string" }, author: { type: "string" }, lang: { type: "string" } },
			1,
		);
		const dir = positionals[0] ?? values.dir;
		if (!dir) throw new UsageError("init needs a folder: tsuzuki init <dir> --lang zh|ko|ja.");
		const lang = values.lang;
		if (lang === undefined || !isLang(lang)) {
			throw new UsageError("--lang is required and must be zh, ko or ja.");
		}
		if (existsSync(workspacePaths(dir).config)) {
			throw new Error(
				`${resolve(dir)} already has a tsuzuki.json. Use it with -C, or pick another folder.`,
			);
		}
		const workspace = initWorkspace(dir, {
			title: values.title ?? basename(resolve(dir)),
			author: values.author ?? null,
			sourceLang: lang,
		});
		const { config } = workspace.paths;
		workspace.close();
		print(cli, `Created ${config}.`);
		print(cli, `Next: tsuzuki import -C ${dir} --raw <path> --human <path>`);
		return 0;
	},
};
