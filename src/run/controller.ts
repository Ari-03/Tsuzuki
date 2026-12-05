// The run controller (ARCHITECTURE section 8): bounded concurrency, pause as
// drain, stop as abort, the budget guard and error handling. It knows nothing
// about chapters, providers or the terminal.

import type {
	Job,
	JobResult,
	PauseReason,
	RunController,
	RunOptions,
	RunSnapshot,
	RunState,
} from "../core/run.ts";
import { EngineError, pausesRun } from "../engines/engine.ts";

/** Time source and timer. Tests pass a fake pair so cooldowns need no real waiting. */
export type RunClock = {
	now: () => number;
	/** Resolves after `ms`, or early once `signal` aborts (the run ended). */
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

const REAL_CLOCK: RunClock = {
	now: () => Date.now(),
	sleep: (ms, signal) =>
		new Promise((resolve) => {
			if (signal.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
		}),
};

/**
 * Each job, in flight or next, reserves this multiple of its expected cost;
 * once it dispatches an attempt, this multiple of the larger of that
 * attempt's estimate and the cost per chapter measured so far (U73). A job
 * expected to cost nothing (saved without a call) reserves nothing.
 */
const RESERVE_FACTOR = 1.5;
/** Cooldown after a slow-down error that carried no retry-after. */
const DEFAULT_COOLDOWN_MS = 30_000;
/** A job put back this many times for slow-down errors fails on the next one. */
const MAX_REQUEUES = 5;
/** This many failed jobs in a row, with no success between, pause the run. */
const FAILURE_STREAK = 5;

type Settled = { ok: true; result: JobResult } | { ok: false; error: unknown };

/**
 * Paid work after the last job (learn's style and voices calls, the eval
 * judge), run inside the controller so stop aborts its `signal`. Its calls,
 * like the jobs', pass `dispatch` before each attempt, so a pause holds the
 * next one. Resolves null when it is done, or with the reason the run pauses;
 * after such a pause `resume` runs it again from the start, and it skips the
 * work it saved before.
 */
export type Finisher = (signal: AbortSignal) => Promise<PauseReason | null>;

/**
 * Awaited before each provider attempt of a job or of the finisher, retries
 * and fallbacks included (the clearance gate's `beforeAttempt`). `signal` is
 * the job's or the finisher's; `costUsd` is what this attempt is expected to
 * cost. The attempt reserves the larger of its own estimate and the cost per
 * job measured so far (U73), in place of what its job held until then, so a
 * fallback on a dearer model is priced as itself (U66) and a cheap estimate
 * never undercuts what chapters have cost; the caller books each settled
 * attempt's charge before the next one asks. The hook publishes a snapshot,
 * so spend made so far shows, and then resolves only while the run is still
 * running and the live budget covers what is spent and reserved: a listener that pauses on that snapshot holds this
 * attempt too (U67). When the budget does not cover it, the run drains for
 * budget. While the run drains or is paused, the attempt is held until
 * resume (when it checks again) or stop (when it rejects with `RunHalted`),
 * so a pause stops spending at once and a held job keeps what it paid for.
 */
export type Dispatch = (signal: AbortSignal, costUsd: number) => Promise<void>;

/** Rejects a held attempt once the run is stopped: nothing more is sent. */
export class RunHalted extends Error {
	override name = "RunHalted";
	constructor() {
		super("The run was stopped before the next call.");
	}
}

/**
 * Builds a controller over `options.jobs`, with its `dispatch` hook. Nothing
 * runs until `start()`. `recordedSpendUsd` reads the novel's recorded spend
 * (the ledger total) live, so a call counts as soon as it is saved, even when
 * its job then fails; without it the controller adds up what finished
 * workers report. `finisher` runs once the queue is empty and nothing is in
 * flight, and not while draining: a pause asked for before it starts holds it
 * for `resume`. The run is `running` (or `draining`) until it resolves, and a
 * rejection makes `start()` reject unless a stop caused it. A draining run is
 * `paused` once every job in flight, and the finisher, has settled or is held
 * at `dispatch`. `clock` replaces real time in tests.
 */
export function createRunController<J extends Job>(
	options: RunOptions<J> & { recordedSpendUsd?: () => number; finisher?: Finisher },
	clock: RunClock = REAL_CLOCK,
): RunController & { dispatch: Dispatch } {
	type Entry = { job: J; attempts: number; requeues: number };
	// `attemptUsd`: the estimate of the attempt the job last dispatched; null before its first.
	type Flight = { entry: Entry; abort: AbortController; attemptUsd: number | null };

	const queue: Entry[] = options.jobs.map((job) => ({ job, attempts: 0, requeues: 0 }));
	const flights = new Set<Flight>();
	const counts = { done: 0, flagged: 0, refused: 0, blocked: 0, failed: 0, aborted: 0 };
	const listeners = new Set<(snapshot: RunSnapshot) => void>();
	const ended = Promise.withResolvers<RunSnapshot>();
	// Aborted when the run ends, so a pending cooldown timer does not keep the process alive.
	const timers = new AbortController();

	let state: RunState = { kind: "idle" };
	let budgetUsd = options.budgetUsd;
	let concurrency = Math.max(1, Math.floor(options.concurrency));
	let effective = concurrency;
	let reportedUsd = 0;
	let resultCount = 0;
	let primed = !options.primeFirst;
	let cooldownUntil = 0;
	let waking = false;
	let streak = 0;
	let startedAt = 0;
	// The finisher's abort while it runs, and whether it is done (true when there is none).
	let finishing: AbortController | null = null;
	let finishDone = !options.finisher;
	// Attempts held at `dispatch`, and how to wake them on resume or stop.
	let held = 0;
	const wakers = new Set<() => void>();
	const wakeHeld = () => {
		for (const wake of [...wakers]) wake();
	};

	const spentUsd = options.recordedSpendUsd ?? (() => options.spentBeforeUsd + reportedUsd);
	const runSpentUsd = () => spentUsd() - options.spentBeforeUsd;
	// This run's spend, failed jobs' calls included, per finished job.
	const avgCostUsd = () => (resultCount > 0 ? runSpentUsd() / resultCount : null);
	// What a job not yet finished is expected to cost: nothing for a job priced at nothing.
	const expectedFor = (job: J) =>
		job.estimateUsd === 0 ? 0 : Math.max(job.estimateUsd, avgCostUsd() ?? 0);
	const reserveFor = (job: J) => RESERVE_FACTOR * expectedFor(job);
	// What a job in flight holds: before its first attempt, its own reserve; after, its attempt's
	// estimate, never below the cost per job measured so far (U73), so a cheap estimate cannot
	// free room the chapters already showed they need. A dearer fallback keeps its own (U66).
	const heldBy = ({ entry, attemptUsd }: Flight) => {
		if (attemptUsd === null) return reserveFor(entry.job);
		const floor = entry.job.estimateUsd === 0 ? 0 : (avgCostUsd() ?? 0);
		return RESERVE_FACTOR * Math.max(attemptUsd, floor);
	};
	const reservedUsd = () => [...flights].reduce((sum, f) => sum + heldBy(f), 0);

	const snapshot = (): RunSnapshot => {
		const avg = avgCostUsd();
		const remaining = [...queue, ...[...flights].map((f) => f.entry)].reduce(
			(sum, { job }) => sum + (job.estimateUsd === 0 ? 0 : (avg ?? job.estimateUsd)),
			0,
		);
		return {
			state,
			total: options.jobs.length,
			pending: queue.length,
			inFlight: flights.size,
			...counts,
			spentUsd: spentUsd(),
			runSpentUsd: runSpentUsd(),
			budgetUsd,
			avgCostUsd: avg,
			projectedUsd: spentUsd() + remaining,
			concurrency,
			startedAt,
			finishing: finishing !== null,
		};
	};

	const end = (kind: "stopped" | "finished") => {
		state = { kind };
		timers.abort();
		ended.resolve(snapshot());
	};

	// Settles draining and stopping, detects the end, and starts jobs while the rules allow.
	const pump = () => {
		if (state.kind === "stopping") {
			if (flights.size === 0 && finishing === null) end("stopped");
			return;
		}
		if (state.kind !== "running" && state.kind !== "draining") return;
		if (queue.length === 0 && flights.size === 0 && finishDone) return end("finished");
		// Draining before the finisher: a pause holds it until resume, and lets a running one settle.
		// Attempts held at `dispatch` send nothing until resume, so they do not keep the run draining.
		if (state.kind === "draining") {
			if (flights.size + (finishing === null ? 0 : 1) === held) {
				state = { kind: "paused", reason: state.reason };
			}
			return;
		}
		if (queue.length === 0 && flights.size === 0) {
			if (finishing === null && options.finisher) runFinish(options.finisher);
			return;
		}
		for (let next = queue[0]; next; next = queue[0]) {
			const wait = cooldownUntil - clock.now();
			if (wait > 0) return wake(wait);
			if (flights.size >= (primed ? effective : 1)) return;
			// A job expected to cost nothing makes no call, so spend over the budget never holds it (U60).
			if (budgetUsd !== null && expectedFor(next.job) > 0) {
				if (spentUsd() + reservedUsd() + reserveFor(next.job) > budgetUsd) {
					if (flights.size === 0) {
						state = { kind: "paused", reason: { kind: "budget", spentUsd: spentUsd(), budgetUsd } };
					}
					return;
				}
			}
			queue.shift();
			launch(next);
		}
	};

	const update = () => {
		pump();
		const current = snapshot();
		for (const listener of listeners) listener(current);
	};

	const wake = (ms: number) => {
		if (waking) return;
		waking = true;
		void clock.sleep(ms, timers.signal).then(() => {
			waking = false;
			update();
		});
	};

	const launch = (entry: Entry) => {
		const flight: Flight = { entry, abort: new AbortController(), attemptUsd: null };
		flights.add(flight);
		const run = async (): Promise<Settled> => {
			try {
				return { ok: true, result: await options.worker(entry.job, flight.abort.signal) };
			} catch (error) {
				return { ok: false, error };
			}
		};
		void run().then((settled) => {
			flights.delete(flight);
			settle(flight, settled);
			update();
		});
	};

	const dispatch: Dispatch = async (signal, costUsd) => {
		// A launch runs its worker up to here inside `pump`; yield first, so this never re-enters
		// it, and attempts start in the order their jobs were launched.
		await Promise.resolve();
		const flight = [...flights].find((f) => f.abort.signal === signal);
		// A job's attempt replaces its job's reserve (`heldBy`); the finisher runs alone, so it adds
		// its own estimate's.
		if (flight) flight.attemptUsd = costUsd;
		const finisherUsd = flight ? 0 : RESERVE_FACTOR * costUsd;
		const covered = () =>
			budgetUsd === null || spentUsd() + reservedUsd() + finisherUsd <= budgetUsd;
		for (;;) {
			const stopped = state.kind === "stopping" || state.kind === "stopped";
			if (signal.aborted || stopped || state.kind === "finished") throw new RunHalted();
			if (state.kind === "running") {
				if (budgetUsd !== null && !covered()) {
					state = { kind: "draining", reason: { kind: "budget", spentUsd: spentUsd(), budgetUsd } };
				} else {
					update();
					// A listener may have paused, stopped or lowered the budget on that snapshot.
					if (state.kind === "running" && !signal.aborted && covered()) return;
					continue;
				}
			}
			// Draining or paused: hold this attempt until resume or stop, then look again.
			held += 1;
			const woken = new Promise<void>((resolve) => {
				const wake = () => {
					wakers.delete(wake);
					signal.removeEventListener("abort", wake);
					resolve();
				};
				wakers.add(wake);
				signal.addEventListener("abort", wake, { once: true });
			});
			update();
			await woken;
			held -= 1;
		}
	};

	// Starts the finisher outside the current update, so its first call cannot re-enter pump.
	const runFinish = (finish: Finisher) => {
		const abort = new AbortController();
		finishing = abort;
		void Promise.resolve()
			.then(() => finish(abort.signal))
			.then(
				(reason) => {
					finishing = null;
					// A stop ends the run as stopped whatever the finisher did.
					if (state.kind !== "stopping") {
						if (reason === null) finishDone = true;
						else state = { kind: "paused", reason };
					}
					update();
				},
				(error: unknown) => {
					finishing = null;
					// Stopped while held or in a call: pump ends the run as stopped.
					if (state.kind === "stopping") return update();
					state = { kind: "stopped" };
					timers.abort();
					ended.reject(error);
				},
			);
	};

	const settle = (flight: Flight, settled: Settled) => {
		// A worker that resolved has committed its result, so it counts even after a stop.
		// Stop discards only an aborted job that failed; it stays pending in the database.
		if (!settled.ok && flight.abort.signal.aborted) {
			counts.aborted += 1;
			return;
		}
		if (settled.ok) {
			const { result } = settled;
			primed = true;
			streak = 0;
			reportedUsd += result.costUsd;
			resultCount += 1;
			counts[result.mark] += 1;
			effective = Math.min(concurrency, effective + 1);
			return;
		}
		handleError(flight.entry, settled.error);
	};

	const handleError = (entry: Entry, error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof EngineError && pausesRun(error)) {
			queue.unshift(entry);
			if (state.kind === "running" || state.kind === "draining") {
				state = { kind: "draining", reason: { kind: "engine", error: error.kind, message } };
			}
			return;
		}
		if (
			error instanceof EngineError &&
			(error.kind === "rate-limited" || error.kind === "overloaded")
		) {
			entry.requeues += 1;
			if (entry.requeues > MAX_REQUEUES) return fail(message);
			queue.unshift(entry);
			effective = 1;
			const until = clock.now() + (error.detail.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
			cooldownUntil = Math.max(cooldownUntil, until);
			return;
		}
		entry.attempts += 1;
		if (entry.attempts < options.maxAttempts) {
			// Retry ahead of untouched jobs, so a systematic error fails jobs one at a time.
			queue.unshift(entry);
			return;
		}
		fail(message);
	};

	const fail = (message: string) => {
		counts.failed += 1;
		streak += 1;
		if (streak >= FAILURE_STREAK && (state.kind === "running" || state.kind === "draining")) {
			state = {
				kind: "draining",
				reason: { kind: "failures", consecutive: streak, lastMessage: message },
			};
		}
	};

	return {
		start() {
			if (state.kind === "idle") {
				startedAt = clock.now();
				state = { kind: "running" };
				update();
			}
			return ended.promise;
		},
		pause() {
			if (state.kind !== "running") return;
			state = { kind: "draining", reason: { kind: "user" } };
			update();
		},
		resume() {
			if (state.kind !== "draining" && state.kind !== "paused") return;
			state = { kind: "running" };
			streak = 0;
			update();
			wakeHeld();
		},
		stop() {
			if (state.kind === "stopping" || state.kind === "stopped" || state.kind === "finished") {
				return;
			}
			state = { kind: "stopping" };
			for (const flight of flights) flight.abort.abort();
			finishing?.abort();
			wakeHeld();
			update();
		},
		setBudget(next) {
			budgetUsd = next;
			update();
		},
		setConcurrency(next) {
			const value = Math.max(1, Math.floor(next));
			// A slowed-down run stays slow; otherwise the new value applies at once.
			effective = effective >= concurrency ? value : Math.min(effective, value);
			concurrency = value;
			update();
		},
		snapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispatch,
	};
}
