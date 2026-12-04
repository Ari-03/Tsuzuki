#!/usr/bin/env bun
// The `tsuzuki` command: picks a subcommand, runs it, and turns errors into
// one plain sentence and an exit code (ARCHITECTURE section 2).

import type { EngineProvider } from "../engines/engine.ts";
import { createEngine } from "../engines/factory.ts";
import { alignCommand } from "./commands/align.ts";
import { evalCommand } from "./commands/eval.ts";
import { exportCommand } from "./commands/export.ts";
import { importCommand } from "./commands/import.ts";
import { init } from "./commands/init.ts";
import { learnCommand } from "./commands/learn.ts";
import { prepassCommand } from "./commands/prepass.ts";
import { statusCommand } from "./commands/status.ts";
import { translateCommand } from "./commands/translate.ts";
import { uiCommand } from "./commands/ui.ts";
import { type CliContext, type Command, UsageError } from "./context.ts";

/** Every pipeline command, in the order a new novel uses them. */
export const COMMANDS: Command[] = [
	init,
	importCommand,
	alignCommand,
	learnCommand,
	prepassCommand,
	translateCommand,
	evalCommand,
	exportCommand,
	statusCommand,
];

/** Every command `main` accepts: the pipeline commands, then `ui`, the web control panel. */
const ALL_COMMANDS: Command[] = [...COMMANDS, uiCommand];

/** The top-level `--help` text. */
export function usage(): string {
	const width = Math.max(...ALL_COMMANDS.map((c) => c.name.length));
	return [
		"Usage: tsuzuki <command> [-C <novel folder>] [options]",
		"",
		"Continues an English translation of a Chinese, Korean or Japanese web novel.",
		"",
		"Commands:",
		...ALL_COMMANDS.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`),
		"",
		"Every command takes -C, --dir <folder> (default: the current folder).",
		"Run `tsuzuki <command> --help` for its flags.",
	].join("\n");
}

/** What `main` can take from the caller instead of the real process. */
export type MainDeps = {
	engines?: EngineProvider;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
	stdin?: NodeJS.ReadStream;
	isTty?: boolean;
};

/**
 * Runs `tsuzuki` with `argv` (the arguments after the program name) and
 * returns the exit code: 0 on success, 1 when a command failed (with one
 * sentence saying what to do next), 2 for an unknown command or flag.
 */
export async function main(argv: string[], deps: MainDeps = {}): Promise<number> {
	const cli: CliContext = {
		engines: deps.engines ?? ((id) => createEngine(id)),
		stdout: deps.stdout ?? ((text) => process.stdout.write(text)),
		stderr: deps.stderr ?? ((text) => process.stderr.write(text)),
		stdin: deps.stdin ?? process.stdin,
		isTty: deps.isTty ?? Boolean(process.stdin.isTTY && process.stderr.isTTY),
		columns: () => process.stderr.columns ?? 80,
	};
	const [name, ...args] = argv;
	if (name === undefined) {
		cli.stderr(`${usage()}\n`);
		return 2;
	}
	if (name === "--help" || name === "-h" || name === "help") {
		cli.stdout(`${usage()}\n`);
		return 0;
	}
	const command = ALL_COMMANDS.find((c) => c.name === name);
	if (!command) {
		cli.stderr(`Unknown command "${name}".\n\n${usage()}\n`);
		return 2;
	}
	if (args.includes("--help") || args.includes("-h")) {
		cli.stdout(`${command.usage}\n`);
		return 0;
	}
	try {
		return await command.run(args, cli);
	} catch (error) {
		if (error instanceof UsageError) {
			cli.stderr(`${error.message}\n\n${command.usage}\n`);
			return 2;
		}
		cli.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
