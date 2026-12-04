// Runs a prepared learn, prepass, translate or eval run for a CLI command:
// `driveStep` (through `PreparedRun.run`) with the status line and key
// controls attached, then the outcome and the run's closing lines.

import {
	FinishFailed,
	type JobFailure,
	type PreparedRun,
	type RunHooks,
	type StepOutcome,
} from "../app/index.ts";
import { type CliContext, formatUsd, print, warn } from "./context.ts";
import { attachControls } from "./controls.ts";
import { countsText, createStatusWriter, describePause } from "./status-line.ts";

/**
 * The CLI's hooks for a run: the status line on stderr and the key controls on
 * stdin. Without a TTY nobody can resume, so a pause ends the run as `paused`.
 */
function cliHooks(cli: CliContext, prepared: PreparedRun): RunHooks {
	const { command, choice } = prepared;
	return {
		endOnPause: () => !cli.isTty,
		warn: (line) => warn(cli, line),
		attach: (controller, run) => {
			const writer = createStatusWriter({
				write: cli.stderr,
				isTty: cli.isTty,
				columns: cli.columns,
				view: (snapshot) => ({
					command,
					snapshot,
					engine: choice.engine,
					model: choice.model,
					effort: choice.effort,
					...run.meter(),
				}),
			});
			const detach = attachControls(controller, cli.stdin, {
				isTty: cli.isTty,
				onMessage: writer.setMessage,
			});
			const unsubscribe = controller.subscribe(writer.update);
			return () => {
				unsubscribe();
				detach();
				writer.close();
			};
		},
	};
}

/**
 * Runs `prepared` with the CLI's hooks, prints how it ended (`reportOutcome`)
 * and the run's closing lines, and returns the exit code with the outcome.
 * When `finish` fails, the failed jobs are printed before the original error
 * is rethrown.
 */
export async function runPrepared(
	cli: CliContext,
	prepared: PreparedRun,
): Promise<{ code: number; outcome: StepOutcome }> {
	try {
		const { outcome, lines } = await prepared.run(cliHooks(cli, prepared));
		const code = reportOutcome(cli, prepared.command, outcome);
		for (const line of lines) print(cli, line);
		return { code, outcome };
	} catch (error) {
		if (!(error instanceof FinishFailed)) throw error;
		// The error ends the command before reportOutcome: name the failed jobs first.
		printFailures(cli, error.failures);
		throw error.cause;
	}
}

/**
 * Prints how a run ended in one or two plain sentences, then one line per
 * failed job with its label and last error, and returns the exit code: 0 for
 * every outcome, since a pause or stop is the owner's to resolve.
 */
export function reportOutcome(cli: CliContext, command: string, outcome: StepOutcome): number {
	const s = outcome.snapshot;
	const done = `${s.done} done · ${countsText(s)}`;
	const spend = `spent ${formatUsd(s.runSpentUsd)} this run, ${formatUsd(s.spentUsd)} in total`;
	switch (outcome.kind) {
		case "finished":
			print(cli, `${command} finished: ${done}; ${spend}.`);
			if (s.failed > 0) {
				print(
					cli,
					`${s.failed} failed jobs stay pending. Run \`tsuzuki ${command}\` again to retry them.`,
				);
			}
			break;
		case "paused":
			print(cli, `${command} ${describePause(outcome.reason, false)}`);
			print(cli, `So far: ${done}; ${spend}.`);
			break;
		case "stopped":
			print(
				cli,
				`${command} stopped: ${done}; ${spend}. Saved work is kept; run \`tsuzuki ${command}\` again to resume.`,
			);
			break;
	}
	if (s.failed > 0) printFailures(cli, outcome.failures);
	return 0;
}

/** One line per failed job: its label and last error. */
function printFailures(cli: CliContext, failures: JobFailure[]): void {
	for (const { label, message } of failures) print(cli, `  failed: ${label}: ${message}`);
}
