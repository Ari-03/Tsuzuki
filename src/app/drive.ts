// Drives one pipeline Step through the run controller and records the run in
// the store, without a terminal. The CLI attaches its status line and keys;
// the web UI attaches its buttons and event stream. Every safety rule a run
// depends on (clearance gate, the controller's hold before each attempt,
// clearance check around `finish`) is applied here, so no caller can skip
// it. So is saving a budget changed mid-run to tsuzuki.json.

import type {
	Job,
	JobResult,
	PauseReason,
	RunController,
	RunSnapshot,
	Step,
	Worker,
} from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import {
	EngineError,
	type EngineProvider,
	type EngineRequest,
	pausesRun,
} from "../engines/engine.ts";
import { requestCostUsd } from "../knowledge/index.ts";
import { createRunController, type Dispatch, type Finisher, RunHalted } from "../run/controller.ts";
import { workspaceEngines } from "./engines.ts";
import { withdrawUnreleased } from "./export.ts";

/** A job whose last attempt failed, with that attempt's error message. */
export type JobFailure = { label: string; message: string };

/**
 * How a run ended. `paused` is an outcome when the caller ends the run on a
 * pause (`endOnPause`) and always for `clearance-changed`. `failures` lists
 * the jobs whose last attempt failed.
 */
export type StepOutcome = { runId: number; snapshot: RunSnapshot; failures: JobFailure[] } & (
	| { kind: "finished" }
	| { kind: "stopped" }
	| { kind: "paused"; reason: PauseReason }
);

/** What the status line or run panel shows besides the snapshot: cache use and the `~` flag. */
export type RunMeter = { cacheShare: number | null; hasEstimate: boolean };

/** One job's result as `onJob` reports it. `costIsEstimate` is true when part of `costUsd` was priced by estimate. */
export type JobOutcome = ({ kind: "saved" } & JobResult) | { kind: "failed"; message: string };

/**
 * A step as `driveStep` drives it. `attemptCostUsd` prices one attempt for
 * the controller's reserve (the translate step prices a chapter on the
 * attempt's model); without it an attempt is priced by `requestCostUsd`.
 */
export type DrivenStep<J extends Job> = Step<J> & {
	attemptCostUsd?: (request: EngineRequest) => number;
};

/** Everything `driveStep` needs besides the step builder. */
export type DriveOptions<J extends Job> = {
	workspace: Workspace;
	/** The bare provider. driveStep puts the clearance gate, with the controller's hold, and the meter around it. */
	engines: EngineProvider;
	/** Command name, recorded in `runs`. */
	command: string;
	concurrency: number;
	/** Rebuilds the EPUB: every 25 saved jobs and at pause, stop and the end. */
	rebuildEpub?: () => Promise<void>;
	/** True ends the run as `paused` (the CLI without a TTY). A clearance-changed pause always ends it. */
	endOnPause: (reason: PauseReason) => boolean;
	/**
	 * Called once, before the controller starts. Returns the detach function,
	 * called once when the controller is done, after `finish`. The controller's
	 * `subscribe` stops delivering after the snapshot that made the run end on a
	 * pause, and its `setBudget` saves the budget to tsuzuki.json first (it
	 * throws a plain sentence for an amount below zero, and nothing changes).
	 * A `stop` called inside `attach` ends the run stopped before any job
	 * starts or anything is sent (a shutdown that came while it was starting).
	 */
	attach?: (controller: RunController, run: { runId: number; meter: () => RunMeter }) => () => void;
	/** Called after each job is saved or has failed its last attempt. */
	onJob?: (job: J, result: JobOutcome) => void;
	/** A sentence the owner should see mid-run, such as a failed EPUB rebuild. */
	warn: (line: string) => void;
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * An error `step.finish` threw, with the failed jobs of the run attached so
 * the caller can name them before reporting the error. `cause` is the
 * original error and the message is its message.
 */
export class FinishFailed extends Error {
	override name = "FinishFailed";
	constructor(
		cause: unknown,
		readonly failures: JobFailure[],
	) {
		super(messageOf(cause), { cause });
	}
}

const REBUILD_EVERY = 25;
const MAX_ATTEMPTS = 2;
// Jobs whose result is saved. Failed and aborted jobs stay pending.
const savedOf = (s: RunSnapshot) => s.done + s.flagged + s.refused + s.blocked;

/**
 * Records a run, builds the step for it (`build` gets the run id and an engine
 * provider that meters cache use), and drives it with the controller. Budget
 * is the novel's total: spend before this run counts. Every attempt of every
 * call, a job's or `finish`'s, retries and fallbacks included, first awaits
 * the controller's `dispatch` in the clearance gate, priced by the step's
 * `attemptCostUsd` (else `requestCostUsd`): once pause is pressed
 * (or the budget cannot cover it) no further attempt starts, the calls in
 * flight settle, and resume lets the held ones go; stop ends them with
 * nothing sent. `step.finish` runs inside the controller once every job is
 * through, and only with the clearance generation where the step was built.
 * The generation is compared before `finish` and again once it resolves or
 * throws: when it moved (a refusal naming minors there flags chapters) the
 * run ends `paused` for `clearance-changed`, as when the gate stops it. While
 * `finish` runs the run stays `running` with `snapshot.finishing` set: stop
 * aborts its signal and ends the run `stopped`. An engine error in `finish`
 * that pauses runs (credit, spend limit, auth) pauses the run with that
 * reason, and resume runs `finish` again, which skips what it saved (judge
 * verdicts, learn's cached replies). Any other error is rethrown as
 * `FinishFailed`.
 * A pause the caller keeps in the process (`endOnPause` false) rebuilds the
 * EPUB and waits for resume or stop; a `clearance-changed` pause always ends
 * the run, since nothing in this process can fix it and learn needs the lock.
 * However the run ends (finished, paused, stopped or an error),
 * `withdrawUnreleased` runs last, so its files hold released text only.
 */
export async function driveStep<J extends Job>(
	build: (runId: number, engines: EngineProvider) => DrivenStep<J>,
	options: DriveOptions<J>,
): Promise<StepOutcome> {
	const { workspace, command } = options;
	const { store } = workspace;
	// The controller's hook and the step's pricing, set once they exist. Before the controller
	// exists every attempt is refused, so nothing is sent before it can be paused or stopped.
	let dispatch: Dispatch = () => Promise.reject(new RunHalted());
	let attemptCostUsd = requestCostUsd;
	// First, so a fake-engine folder refuses a real engine before anything is recorded.
	const source = workspaceEngines(options.engines, workspace, (request, signal) =>
		dispatch(signal, attemptCostUsd(request)),
	);
	const runId = store.startRun(command);
	let outcome: StepOutcome | null = null;
	try {
		const meter = { cacheRead: 0, prompt: 0, estimate: false };
		const engines: EngineProvider = (id) => {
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
		const step = build(runId, engines);
		attemptCostUsd = step.attemptCostUsd ?? requestCostUsd;
		// The generation the step was built at: `build` is synchronous, so nothing moved it since.
		const generation = store.clearance();

		const report = (job: J, result: JobOutcome) => {
			try {
				options.onJob?.(job, result);
			} catch (error) {
				// A broken listener must not fail a saved job, which would send it again.
				options.warn(`Could not report ${job.label}: ${messageOf(error)}`);
			}
		};
		// Each job's last error, dropped when a retry succeeds. Aborted jobs and errors that
		// pause the run (the pause reason says why) are not failures.
		const failures = new Map<string, JobFailure>();
		// Attempts the worker finished, in order, until the controller has settled them. The
		// controller settles attempts in the order they finish and publishes one snapshot per
		// settle, so `calls - snapshot.inFlight` attempts are settled at every snapshot, and a
		// rise in `snapshot.failed` belongs to the attempt settled last.
		const finished: { job: J; error: string | null }[] = [];
		let calls = 0;
		let settled = 0;
		let failedSeen = 0;
		const worker: Worker<J> = async (job, signal) => {
			calls += 1;
			try {
				const result = await step.worker(job, signal);
				failures.delete(job.id);
				finished.push({ job, error: null });
				report(job, { kind: "saved", ...result });
				return result;
			} catch (error) {
				const failure =
					!signal.aborted && !(error instanceof EngineError && pausesRun(error))
						? messageOf(error)
						: null;
				if (failure !== null) failures.set(job.id, { label: job.label, message: failure });
				finished.push({ job, error: failure });
				throw error;
			}
		};
		const reportFailures = (snapshot: RunSnapshot) => {
			for (; settled < calls - snapshot.inFlight; settled++) {
				const attempt = finished.shift();
				if (!attempt || attempt.error === null || snapshot.failed <= failedSeen) continue;
				failedSeen += 1;
				report(attempt.job, { kind: "failed", message: attempt.error });
			}
		};

		const clearancePause = (): PauseReason => ({
			kind: "engine",
			error: "clearance-changed",
			message: store.clearanceReason() ?? "the clearance changed",
		});
		// Holds the error of a `step.finish` that failed for a reason no pause covers; rethrown at the end.
		const finishErrors: { error: unknown }[] = [];
		const finisher: Finisher = async (signal) => {
			// A job may raise the generation with no later attempt left for the gate to stop.
			if (store.clearance() !== generation) return clearancePause();
			if (!step.finish) return null;
			try {
				await step.finish(signal);
				// What finish built may be published already; the next run builds it again.
				return store.clearance() !== generation ? clearancePause() : null;
			} catch (error) {
				// A refusal naming minors flagged chapters (or another write moved the generation):
				// what finish was building is stale, so the run pauses for a rebuild.
				if (store.clearance() !== generation) return clearancePause();
				// Credit, spend limit or auth: the owner acts, then resume runs finish again.
				if (error instanceof EngineError && pausesRun(error) && !signal.aborted) {
					return { kind: "engine", error: error.kind, message: error.message };
				}
				// A stop aborted it; the controller ends the run as stopped.
				if (!signal.aborted) finishErrors.push({ error });
				return null;
			}
		};

		const estimateBefore = store.spendByPurpose().some((row) => row.hasEstimate);
		const readMeter = (): RunMeter => ({
			cacheShare: meter.prompt > 0 ? meter.cacheRead / meter.prompt : null,
			hasEstimate: estimateBefore || meter.estimate,
		});
		const controller = createRunController({
			jobs: step.jobs,
			worker,
			concurrency: options.concurrency,
			budgetUsd: workspace.config.budgetUsd,
			spentBeforeUsd: store.totalSpendUsd(),
			recordedSpendUsd: () => store.totalSpendUsd(),
			primeFirst: step.primeFirst,
			maxAttempts: MAX_ATTEMPTS,
			finisher,
		});
		dispatch = controller.dispatch;

		// EPUB rebuilds run one at a time, in order, and at most one waits: a waiting
		// rebuild reads every chapter saved by the time it starts, so a second one
		// queued behind it would add nothing. Without this, chapters that save faster
		// than a book builds (cached replies) queue a rebuild per 25 chapters.
		let rebuilds = Promise.resolve();
		let waiting = false;
		const rebuild = () => {
			const fn = options.rebuildEpub;
			if (!fn || waiting) return;
			waiting = true;
			rebuilds = rebuilds
				.then(() => {
					waiting = false;
					return fn();
				})
				.catch((error: unknown) => {
					options.warn(`Could not rebuild the EPUB: ${messageOf(error)}`);
				});
		};

		// What `attach` subscribes to: the controller's snapshots until the run ends on a pause.
		const listeners = new Set<(snapshot: RunSnapshot) => void>();
		let pausedFor: PauseReason | null = null;
		let lastState = "idle";
		let lastBatch = 0;
		const unsubscribe = controller.subscribe((snapshot) => {
			reportFailures(snapshot);
			if (pausedFor) return;
			for (const listener of listeners) listener(snapshot);
			const batch = Math.floor(savedOf(snapshot) / REBUILD_EVERY);
			if (batch > lastBatch) rebuild();
			lastBatch = batch;
			const { state } = snapshot;
			if (state.kind === "paused" && lastState !== "paused") {
				const clearance =
					state.reason.kind === "engine" && state.reason.error === "clearance-changed";
				if (!clearance && !options.endOnPause(state.reason)) rebuild();
				else {
					// Nobody will resume, or resuming cannot help: end the run here (the EPUB is
					// rebuilt at the end); running the command again continues it.
					pausedFor = state.reason;
					queueMicrotask(() => controller.stop());
				}
			}
			lastState = state.kind;
		});
		const detach =
			options.attach?.(
				{
					...controller,
					subscribe(listener) {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
					// Saved under this run's lock before the controller takes it, so a crash keeps it.
					setBudget(budgetUsd) {
						if (budgetUsd !== null && !(Number.isFinite(budgetUsd) && budgetUsd >= 0)) {
							throw new Error("A budget must be a dollar amount of zero or more.");
						}
						workspace.saveConfig({ ...workspace.config, budgetUsd });
						controller.setBudget(budgetUsd);
					},
				},
				{ runId, meter: readMeter },
			) ?? (() => {});

		const final = await controller.start().finally(() => {
			unsubscribe();
			detach();
		});
		const [failedFinish] = finishErrors;
		if (failedFinish) throw new FinishFailed(failedFinish.error, [...failures.values()]);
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
		// Every outcome, the caller still holding the lock: a run that flagged or blocked a
		// chapter leaves no file the owner can open that holds text set aside (U38).
		await withdrawUnreleased(workspace).catch((error: unknown) => {
			options.warn(`Could not remove the files of chapters set aside: ${messageOf(error)}`);
		});
	}
}
