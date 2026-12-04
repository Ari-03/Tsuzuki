// What every command gets: where to print, which engines exist, the terminal,
// plus the small parsing and error helpers the commands share.

import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import type { Workspace } from "../core/store.ts";
import type { EngineId, ModelChoice, NovelConfig } from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { clearanceGate } from "../engines/gate.ts";
import { openWorkspace, parseConfig } from "../store/index.ts";

/** Everything a command needs from the outside world. Tests build one with fakes. */
export type CliContext = {
	engines: EngineProvider;
	/** Writes raw text to stdout. */
	stdout: (text: string) => void;
	/** Writes raw text to stderr. The status line draws here. */
	stderr: (text: string) => void;
	stdin: NodeJS.ReadStream;
	/** True when keys can be read and the status line can redraw in place. */
	isTty: boolean;
	/** Terminal width for the status line. */
	columns: () => number;
};

/** One `tsuzuki <name>` command. `run` returns the exit code. */
export type Command = {
	name: string;
	summary: string;
	/** Full `--help` text. */
	usage: string;
	run: (args: string[], cli: CliContext) => Promise<number>;
};

/** Bad arguments: main prints the message and the command's usage, and exits 2. */
export class UsageError extends Error {
	override name = "UsageError";
}

/** Prints one line to stdout. */
export function print(cli: CliContext, line = ""): void {
	cli.stdout(`${line}\n`);
}

/** Prints one line to stderr. */
export function warn(cli: CliContext, line: string): void {
	cli.stderr(`${line}\n`);
}

/** `-C, --dir` is accepted by every command. */
const COMMON = { dir: { type: "string", short: "C" } } as const satisfies ParseArgsOptionsConfig;

/**
 * Parses a command's flags strictly with `node:util` parseArgs, adding
 * `-C/--dir`. A boolean flag `--x` also takes `--no-x`. Unknown flags, missing
 * values and more than `maxPositionals` positionals become a UsageError.
 */
export function parseFlags<const O extends ParseArgsOptionsConfig>(
	args: string[],
	options: O,
	maxPositionals = 0,
) {
	const parse = () => {
		try {
			return parseArgs({
				args,
				options: { ...COMMON, ...options },
				strict: true,
				allowPositionals: true,
				allowNegative: true,
			});
		} catch (error) {
			throw new UsageError(error instanceof Error ? error.message : String(error));
		}
	};
	const parsed = parse();
	if (parsed.positionals.length > maxPositionals) {
		throw new UsageError(`Unexpected argument "${parsed.positionals[maxPositionals]}".`);
	}
	return parsed;
}

/** A whole-number flag value, or undefined when the flag was not given. */
export function intFlag(value: string | undefined, flag: string, min = 1): number | undefined {
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!Number.isInteger(n) || n < min) {
		throw new UsageError(`--${flag} must be a whole number of at least ${min}, not "${value}".`);
	}
	return n;
}

/** A dollar amount flag (`--budget 60` or `--budget 60.50`), or undefined. */
export function usdFlag(value: string | undefined, flag: string): number | undefined {
	if (value === undefined) return undefined;
	const n = Number(value.replace(/^\$/, ""));
	if (!Number.isFinite(n) || n < 0 || value.trim() === "") {
		throw new UsageError(`--${flag} must be a dollar amount such as 60 or 12.50, not "${value}".`);
	}
	return n;
}

/** `--from/--to` as an inclusive raw range, or null when neither was given. */
export function rangeFlags(
	values: { from?: string; to?: string },
	lastIndex: number,
): { from: number; to: number } | null {
	const from = intFlag(values.from, "from");
	const to = intFlag(values.to, "to");
	if (from === undefined && to === undefined) return null;
	const range = { from: from ?? 1, to: to ?? lastIndex };
	if (range.to < range.from) throw new UsageError("--to must not be before --from.");
	return range;
}

/** Meta key set on a novel folder the first time an engine is called with TSUZUKI_ENGINE=fake. */
export const FAKE_ENGINE_META_KEY = "fake_engine_used";

/**
 * The fake engine's content checks always come back clean, so its notes must never
 * clear a chapter for a real model. A mutating command without TSUZUKI_ENGINE=fake
 * refuses to run on a folder `markFakeUse` marked.
 */
function guardFakeMarker(workspace: Workspace, env: NodeJS.ProcessEnv = process.env): void {
	if (env.TSUZUKI_ENGINE === "fake") return;
	if (workspace.store.getMeta(FAKE_ENGINE_META_KEY) !== null) {
		throw new Error(
			"This novel folder was used with TSUZUKI_ENGINE=fake, so its content checks are fake. " +
				'Start a new folder with "tsuzuki init" before using a real engine.',
		);
	}
}

/**
 * Under TSUZUKI_ENGINE=fake, wraps `engines` so the folder is marked right before
 * its first engine call; otherwise returns `engines` as is. Every command that
 * calls an engine gets its provider from `workspaceEngines`, which passes it through
 * here while the command holds the novel's lock.
 */
export function markFakeUse(
	workspace: Workspace,
	engines: EngineProvider,
	env: NodeJS.ProcessEnv = process.env,
): EngineProvider {
	if (env.TSUZUKI_ENGINE !== "fake") return engines;
	const { store } = workspace;
	return (id) => {
		const availability = engines(id);
		if (availability.kind === "unavailable") return availability;
		const { engine } = availability;
		return {
			kind: "ready",
			engine: {
				id: engine.id,
				complete(request, signal) {
					if (store.getMeta(FAKE_ENGINE_META_KEY) === null) {
						store.setMeta(FAKE_ENGINE_META_KEY, new Date().toISOString());
					}
					return engine.complete(request, signal);
				},
			},
		};
	};
}

/**
 * The provider every step that sends gets: `cli.engines` behind the clearance
 * gate (ADR 0001), marked under TSUZUKI_ENGINE=fake. Injected fakes pass the
 * same gate. Nothing else may hand a provider to a step that sends. Throws
 * without the fake engine in a folder the fake engine was used in, so commands
 * that send nothing (export, import, align without --verify) still work there.
 */
export function workspaceEngines(cli: CliContext, workspace: Workspace): EngineProvider {
	guardFakeMarker(workspace);
	return markFakeUse(workspace, clearanceGate(cli.engines, workspace.store));
}

/**
 * Opens the workspace named by `-C` (default: the current folder), runs `fn`, and closes it.
 * A mutating command passes its name as `exclusive` to hold the novel's lock meanwhile;
 * read-only ones pass null.
 */
export async function withWorkspace<T>(
	values: { dir?: string },
	exclusive: string | null,
	fn: (workspace: Workspace) => Promise<T>,
): Promise<T> {
	const workspace = openWorkspace(values.dir ?? ".", exclusive === null ? {} : { exclusive });
	try {
		return await fn(workspace);
	} finally {
		workspace.close();
	}
}

/**
 * The translate choice with `--engine/--model/--effort` applied, validated by
 * the same rules as tsuzuki.json. Nothing is saved.
 */
export function overrideChoice(
	config: NovelConfig,
	values: { engine?: string; model?: string; effort?: string },
): ModelChoice {
	const candidate = {
		...config,
		translate: {
			...config.translate,
			...(values.engine !== undefined && { engine: values.engine }),
			...(values.model !== undefined && { model: values.model }),
			...(values.effort !== undefined && { effort: values.effort }),
		},
	};
	try {
		return parseConfig(candidate).translate;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new UsageError(
			`Invalid --engine, --model or --effort: ${message.replace(/^Invalid tsuzuki\.json: translate\./, "")}.`,
		);
	}
}

/** What to do when an engine is missing, by engine. */
export const ENGINE_SETUP: Record<EngineId, string> = {
	"claude-api": "Set ANTHROPIC_API_KEY or run `ant auth login`.",
	"openai-api": "Set OPENAI_API_KEY.",
	"claude-plan": "The claude-plan engine is not part of v1.",
};

/**
 * Throws a plain sentence when the engine for `choice` is unavailable: what to set up for
 * that engine, and the tsuzuki.json `block` that asked for it, as the other way out.
 */
export function requireEngine(
	cli: CliContext,
	choice: ModelChoice,
	block: "translate" | "cheap",
): void {
	const availability = cli.engines(choice.engine);
	if (availability.kind === "unavailable") {
		const [other, name] =
			choice.engine === "claude-api" ? ["openai", "OpenAI"] : ["claude", "Claude"];
		throw new Error(
			`Engine ${choice.engine} is unavailable (${availability.reason}). ${ENGINE_SETUP[choice.engine]} ` +
				`Or point the \`${block}\` block of tsuzuki.json at another engine (\`tsuzuki init --provider ${other}\` sets up a new novel for ${name}).`,
		);
	}
}

/** `$14.82`, `$0.036`, `$0.0012`: enough digits to see small per-chapter costs. */
export function formatUsd(value: number): string {
	const abs = Math.abs(value);
	const digits = abs >= 1 || abs === 0 ? 2 : abs >= 0.01 ? 3 : 4;
	return `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
