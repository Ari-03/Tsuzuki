// `tsuzuki init <dir>`: create a novel folder with every default written out,
// with the model blocks of the chosen provider.

import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DEFAULT_CONFIG, type NovelConfig, type SourceLang } from "../../core/types.ts";
import { initWorkspace, workspacePaths } from "../../store/index.ts";
import { type Command, parseFlags, print, UsageError } from "../context.ts";

const LANGS = ["zh", "ko", "ja"] as const satisfies readonly SourceLang[];

const isLang = (value: string): value is SourceLang => LANGS.some((lang) => lang === value);

/**
 * The model blocks `init --provider` writes. Claude is the defaults; each falls back to the
 * other provider's translate model, which is skipped while that provider is not set up.
 */
const PROVIDERS = {
	claude: {
		translate: DEFAULT_CONFIG.translate,
		cheap: DEFAULT_CONFIG.cheap,
		fallback: DEFAULT_CONFIG.fallback,
	},
	openai: {
		translate: {
			engine: "openai-api",
			model: "gpt-6.2-sol",
			effort: "medium",
			thinking: "adaptive",
		},
		cheap: { engine: "openai-api", model: "gpt-6-luna", effort: "low", thinking: "off" },
		fallback: DEFAULT_CONFIG.translate,
	},
} as const satisfies Record<string, Pick<NovelConfig, "translate" | "cheap" | "fallback">>;

type Provider = keyof typeof PROVIDERS;

const isProvider = (value: string): value is Provider => Object.hasOwn(PROVIDERS, value);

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
		if (lang === undefined || !isLang(lang)) {
			throw new UsageError("--lang is required and must be zh, ko or ja.");
		}
		const provider = values.provider ?? "claude";
		if (!isProvider(provider)) throw new UsageError("--provider must be claude or openai.");
		if (existsSync(workspacePaths(dir).config)) {
			throw new Error(
				`${resolve(dir)} already has a tsuzuki.json. Use it with -C, or pick another folder.`,
			);
		}
		const workspace = initWorkspace(
			dir,
			{
				title: values.title ?? basename(resolve(dir)),
				author: values.author ?? null,
				sourceLang: lang,
			},
			PROVIDERS[provider],
		);
		const { config } = workspace.paths;
		workspace.close();
		print(cli, `Created ${config}.`);
		print(cli, `Next: tsuzuki import -C ${dir} --raw <path> --human <path>`);
		return 0;
	},
};
