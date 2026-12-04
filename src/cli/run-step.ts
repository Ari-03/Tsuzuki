// Runs one pipeline Step through the run controller with the status line and
// key controls attached, and records the run in the store.

import type { Job, PauseReason, RunSnapshot, Step, Worker } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { ModelChoice } from "../core/types.ts";
import { EngineError, type EngineProvider, pausesRun } from "../engines/engine.ts";
import { BudgetReached, budgetGuard } from "../knowledge/index.ts";
import { createRunController } from "../run/controller.ts";
import { type CliContext, formatUsd, print, warn, workspaceEngines } from "./context.ts";
import { attachControls } from "./controls.ts";
import { countsText, createStatusWriter, describePause, savedOf } from "./status-line.ts";

/** Everything `runStep` needs besides the step. */
export type StepContext = {
	cli: CliContext;
	workspace: Workspace;
	/** Command name, recorded in `runs` and shown on the status line. */
	command: string;
	/** Model choice shown on the status line. */
	choice: ModelChoice;
	concurrency: number;
	/** Rebuilds the EPUB: every 25 saved chapters and at pause, stop and finish. */
	rebuildEpub?: () => Promise<void>;
};

/** A job whose last attempt failed, with that attempt's error message. */
export type JobFailure = { label: string; message: string };

/**
 * How a run ended. Without a TTY a pause ends the process, so `paused` is an
 * outcome. `failures` lists the jobs whose last attempt failed.
 */
export type StepOutcome = { runId: number; snapshot: RunSnapshot; failures: JobFailure[] } & (
	| { kind: "finished" }
	| { kind: "stopped" }
	| { kind: "paused"; reason: PauseReason }
);

const REBUILD_EVERY = 25;
const MAX_ATTEMPTS = 2;

/**
 * Records a run, builds the step for it (`build` gets the run id and an engine
 * provider that meters cache use), and drives it with the controller, the
 * status line and the controls. Budget is the novel's total: spend before
 * this run counts. `step.finish` runs only when the controller finishes with
 * the clearance generation where the step was built (else the run ends
 * `paused` for `clearance-changed`, as when the gate stops it); its
 * paid calls go through `budgetGuard`, a call the budget cannot cover ends
 * the run `paused` with reason budget, and their spend is added to the
 * outcome's totals. An error from `finish` after the generation moved (a
 * refusal naming minors there flags chapters) ends the run `paused` for
 * `clearance-changed`; any other error is rethrown after the
 * failed jobs are printed. Without a TTY nobody can resume, so a pause ends the run
 * as `paused`; so does a `clearance-changed` pause on a TTY, since nothing in this
 * process can fix it and learn needs the lock. A budget raised with `b` is saved to tsuzuki.json.
 */
export async function runStep<J extends Job>(
	build: (runId: number, engines: EngineProvider) => Step<J>,
	context: StepContext,
): Promise<StepOutcome> {
	const { cli, workspace, command } = context;
	const { store } = workspace;
	// First, so a fake-engine folder refuses a real engine before anything is recorded.
	const source = workspaceEngines(cli, workspace);
	const runId = store.startRun(command);
	let outcome: StepOutcome | null = null;
	try {
		const meter = { cacheRead: 0, prompt: 0, estimate: false };
		// Null while the controller runs, since it guards the jobs; the budget once `finish` runs.
		let finishBudget: number | null = null;
		const metered: EngineProvider = (id) => {
			const availability = source(id);
			if (availability.kind === "unavailable") return availability;
			const { engine } = availability;
			return {
				kind: "ready",
				engine: {
					id: engine.id,
					async complete(request, signal) {
						const result = await engine.complete(request, signal);
						const u = result.usage;
						meter.cacheRead += u.cacheRead;
						meter.prompt += u.inputUncached + u.cacheRead + u.cacheWriteShort + u.cacheWriteLong;
						meter.estimate ||= result.costIsEstimate;
						return result;
					},
				},
			};
		};
		const engines = budgetGuard(metered, store, () => finishBudget);

		const step = build(runId, engines);
		// The generation the step was built at: `build` is synchronous, so nothing moved it since.
		const generation = store.clearance();
		// Each job's last error, dropped when a retry succeeds. Aborted jobs and errors that
		// pause the run (the pause reason says why) are not failures.
		const failures = new Map<string, JobFailure>();
		const worker: Worker<J> = async (job, signal) => {
			try {
				const result = await step.worker(job, signal);
				failures.delete(job.id);
				return result;
			} catch (error) {
				if (!signal.aborted && !(error instanceof EngineError && pausesRun(error))) {
					const message = error instanceof Error ? error.message : String(error);
					failures.set(job.id, { label: job.label, message });
				}
				throw error;
			}
		};
		const estimateBefore = store.spendByPurpose().some((row) => row.hasEstimate);
		const controller = createRunController({
			jobs: step.jobs,
			worker,
			concurrency: context.concurrency,
			budgetUsd: workspace.config.budgetUsd,
			spentBeforeUsd: store.totalSpendUsd(),
			recordedSpendUsd: () => store.totalSpendUsd(),
			primeFirst: step.primeFirst,
			maxAttempts: MAX_ATTEMPTS,
		});

		const writer = createStatusWriter({
			write: cli.stderr,
			isTty: cli.isTty,
			columns: cli.columns,
			view: (snapshot) => ({
				command,
				snapshot,
				engine: context.choice.engine,
				model: context.choice.model,
				effort: context.choice.effort,
				cacheShare: meter.prompt > 0 ? meter.cacheRead / meter.prompt : null,
				hasEstimate: estimateBefore || meter.estimate,
			}),
		});
		const detach = attachControls(controller, cli.stdin, {
			isTty: cli.isTty,
			onMessage: writer.setMessage,
		});

		// EPUB rebuilds run one at a time, in order.
		let rebuilds = Promise.resolve();
		const rebuild = () => {
			const fn = context.rebuildEpub;
			if (!fn) return;
			rebuilds = rebuilds.then(fn).catch((error: unknown) => {
				warn(cli, `Could not rebuild the EPUB: ${error instanceof Error ? error.message : error}`);
			});
		};

		let pausedFor: PauseReason | null = null;
		let lastState = "idle";
		let lastBatch = 0;
		const unsubscribe = controller.subscribe((snapshot) => {
			if (pausedFor) return;
			writer.update(snapshot);
			const batch = Math.floor(savedOf(snapshot) / REBUILD_EVERY);
			if (batch > lastBatch) rebuild();
			lastBatch = batch;
			const { state } = snapshot;
			if (state.kind === "paused" && lastState !== "paused") {
				const clearance =
					state.reason.kind === "engine" && state.reason.error === "clearance-changed";
				if (cli.isTty && !clearance) rebuild();
				else {
					// Nobody can press r, or resuming cannot help: end the run here (the EPUB is
					// rebuilt at the end); the next invocation resumes.
					pausedFor = state.reason;
					queueMicrotask(() => controller.stop());
				}
			}
			lastState = state.kind;
		});

		let final: RunSnapshot;
		try {
			final = await controller.start();
		} finally {
			unsubscribe();
			detach();
			writer.close();
		}

		if (final.budgetUsd !== workspace.config.budgetUsd) {
			workspace.saveConfig({ ...workspace.config, budgetUsd: final.budgetUsd });
		}
		// A job may raise the generation with no later attempt left for the gate to stop.
		if (final.state.kind === "finished" && store.clearance() !== generation) {
			const message = store.clearanceReason() ?? "the clearance changed";
			pausedFor = { kind: "engine", error: "clearance-changed", message };
		} else if (final.state.kind === "finished" && step.finish) {
			finishBudget = final.budgetUsd;
			const before = store.totalSpendUsd();
			try {
				await step.finish(new AbortController().signal);
			} catch (error) {
				if (store.clearance() !== generation) {
					// A refusal naming minors flagged chapters (or another write moved the generation):
					// what finish was building is stale, so the run pauses for a rebuild.
					const message = store.clearanceReason() ?? "the clearance changed";
					pausedFor = { kind: "engine", error: "clearance-changed", message };
				} else if (error instanceof BudgetReached) {
					pausedFor = { kind: "budget", spentUsd: error.spentUsd, budgetUsd: error.budgetUsd };
				} else {
					// The error ends the command before reportOutcome: name the failed jobs first.
					printFailures(cli, [...failures.values()]);
					throw error;
				}
			}
			const extra = store.totalSpendUsd() - before;
			final = {
				...final,
				spentUsd: final.spentUsd + extra,
				runSpentUsd: final.runSpentUsd + extra,
			};
		}
		rebuild();
		await rebuilds;

		const ended = { runId, snapshot: final, failures: [...failures.values()] };
		outcome = pausedFor
			? { ...ended, kind: "paused", reason: pausedFor }
			: final.state.kind === "finished"
				? { ...ended, kind: "finished" }
				: { ...ended, kind: "stopped" };
		return outcome;
	} finally {
		store.endRun(runId, outcome?.kind ?? "error");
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
