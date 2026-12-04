// Contract between the run controller, the pipeline steps that feed it and
// the CLI that draws it. Contract file: only the architect changes it.

import type { EngineErrorKind } from "../engines/engine.ts";

/** One unit of work, usually one chapter. `id` is unique within a run, e.g. `raw:412`. */
export type Job = {
	id: string;
	label: string;
	/** Expected cost. The budget guard reserves this until real costs are known. */
	estimateUsd: number;
};

/**
 * What a worker reports for a finished job. The worker has already saved the
 * result and its ledger entries; `costUsd` covers every call it made.
 */
export type JobResult = {
	costUsd: number;
	/** True when part of `costUsd` was priced by estimate. */
	costIsEstimate: boolean;
	mark: "done" | "flagged" | "refused" | "blocked";
};

/**
 * Does one job. Resolves once the result is saved. Rejects with an
 * EngineError when the engine failed; the controller decides whether to
 * retry, fail the job or pause the run. Must honor `signal`.
 */
export type Worker<J extends Job> = (job: J, signal: AbortSignal) => Promise<JobResult>;

/**
 * A pipeline stage packaged for the controller: its jobs, how to do one, and
 * what to do once all of them are through (e.g. merge terms into the glossary).
 * `finish` runs only when the run reaches `finished`.
 */
export type Step<J extends Job> = {
	jobs: J[];
	worker: Worker<J>;
	/** True when jobs share a cached prefix worth priming with the first job. */
	primeFirst: boolean;
	finish?: (signal: AbortSignal) => Promise<void>;
};

/** Why a run stopped dispatching. */
export type PauseReason =
	| { kind: "user" }
	| { kind: "budget"; spentUsd: number; budgetUsd: number }
	| { kind: "engine"; error: EngineErrorKind; message: string }
	| { kind: "failures"; consecutive: number; lastMessage: string };

/**
 * Where a run is.
 * - draining: no new jobs start; in-flight jobs finish and are saved.
 * - paused: nothing in flight; `resume` continues.
 * - stopping: in-flight jobs were aborted and are being discarded.
 * - stopped / finished: terminal.
 */
export type RunState =
	| { kind: "idle" }
	| { kind: "running" }
	| { kind: "draining"; reason: PauseReason }
	| { kind: "paused"; reason: PauseReason }
	| { kind: "stopping" }
	| { kind: "stopped" }
	| { kind: "finished" };

/** Everything the status line needs, as plain data. */
export type RunSnapshot = {
	state: RunState;
	total: number;
	pending: number;
	inFlight: number;
	done: number;
	flagged: number;
	refused: number;
	blocked: number;
	/** Jobs given up on after `maxAttempts`. They stay unsaved and run again next time. */
	failed: number;
	/** Jobs aborted by stop. The provider may still bill them; the meter cannot see that. */
	aborted: number;
	/** Spend counted against the budget: `spentBeforeUsd` plus this run. */
	spentUsd: number;
	/** Spend of this run alone. */
	runSpentUsd: number;
	budgetUsd: number | null;
	/** Mean cost of jobs finished in this run, or null before the first one. */
	avgCostUsd: number | null;
	/** `spentUsd` plus the expected cost of what is left. */
	projectedUsd: number;
	concurrency: number;
	startedAt: number;
	/** True while the step's `finish` runs: stopping now cuts off a paid call. */
	finishing: boolean;
};

export type RunOptions<J extends Job> = {
	jobs: J[];
	worker: Worker<J>;
	concurrency: number;
	budgetUsd: number | null;
	/** Spend already recorded for this novel, so the budget spans runs. */
	spentBeforeUsd: number;
	/** Run the first job alone so it writes the prompt cache before the rest fan out. */
	primeFirst: boolean;
	/** Tries per job for retryable errors before it counts as failed. */
	maxAttempts: number;
};

/**
 * Drives jobs through a worker with bounded concurrency. It knows nothing
 * about chapters, engines' internals or the terminal.
 */
export interface RunController {
	/** Starts dispatching. Resolves when the run reaches `stopped` or `finished`. */
	start(): Promise<RunSnapshot>;
	/** Stop dispatching and let in-flight jobs finish. */
	pause(): void;
	/** Continue from `paused` or `draining`. */
	resume(): void;
	/** Abort in-flight jobs and end the run. */
	stop(): void;
	setBudget(budgetUsd: number | null): void;
	setConcurrency(concurrency: number): void;
	snapshot(): RunSnapshot;
	/** Calls `listener` after every change. Returns the unsubscribe function. */
	subscribe(listener: (snapshot: RunSnapshot) => void): () => void;
}
