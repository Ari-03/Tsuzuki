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
 * Each job, in flight or next, reserves this multiple of its expected cost. A
 * job expected to cost nothing (saved without a call) reserves nothing.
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
 * judge), run inside the controller so stop aborts its `signal`. It awaits
 * `checkpoint()` before each paid call: that publishes a snapshot, so spend
 * made so far shows, and throws `FinishHalted` once pause or stop was asked
 * for, so the call in flight settles and no further one starts. The finisher
 * lets `FinishHalted` through. Resolves null when it is done, or with the
 * reason the run pauses; after either kind of pause `resume` runs it again
 * from the start, and it skips the work it saved before.
 */
export type Finisher = (
	signal: AbortSignal,
	checkpoint: () => Promise<void>,
) => Promise<PauseReason | null>;

/** Thrown by a finisher's `checkpoint` once pause or stop was asked for. */
export class FinishHalted extends Error {
	override name = "FinishHalted";
	constructor() {
		super("The run was paused or stopped before the next finishing call.");
	}
}

/**
 * Builds a controller over `options.jobs`. Nothing runs until `start()`.
 * `recordedSpendUsd` reads the novel's recorded spend (the ledger total) live,
 * so a call counts as soon as it is saved, even when its job then fails;
 * without it the controller adds up what finished workers report.
 * `finisher` runs once the queue is empty and nothing is in flight, and not
 * while draining: a pause asked for before it starts holds it for `resume`.
 * The run is `running` (or `draining`) until it resolves, and a rejection
 * other than `FinishHalted` makes `start()` reject. `clock` replaces real
 * time in tests.
 */
export function createRunController<J extends Job>(
	options: RunOptions<J> & { recordedSpendUsd?: () => number; finisher?: Finisher },
	clock: RunClock = REAL_CLOCK,
): RunController {
	type Entry = { job: J; attempts: number; requeues: number };
	type Flight = { entry: Entry; abort: AbortController };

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

	const spentUsd = options.recordedSpendUsd ?? (() => options.spentBeforeUsd + reportedUsd);
	const runSpentUsd = () => spentUsd() - options.spentBeforeUsd;
	// This run's spend, failed jobs' calls included, per finished job.
	const avgCostUsd = () => (resultCount > 0 ? runSpentUsd() / resultCount : null);
	// What a job not yet finished is expected to cost: nothing for a job priced at nothing.
	const expectedFor = (job: J) =>
		job.estimateUsd === 0 ? 0 : Math.max(job.estimateUsd, avgCostUsd() ?? 0);
	const reserveFor = (job: J) => RESERVE_FACTOR * expectedFor(job);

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
		if (state.kind === "draining") {
			if (flights.size === 0 && finishing === null) {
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
			if (budgetUsd !== null) {
				const reserved = [...flights].reduce(
					(sum, f) => sum + reserveFor(f.entry.job),
					reserveFor(next.job),
				);
				if (spentUsd() + reserved > budgetUsd) {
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
		const flight: Flight = { entry, abort: new AbortController() };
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

	// Before each finishing call: publish what was spent, then halt if pause or stop was asked for.
	const checkpoint = async () => {
		update();
		if (state.kind !== "running") throw new FinishHalted();
	};

	// Starts the finisher outside the current update, so its first call cannot re-enter pump.
	const runFinish = (finish: Finisher) => {
		const abort = new AbortController();
		finishing = abort;
		void Promise.resolve()
			.then(() => finish(abort.signal, checkpoint))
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
					// Halted at a checkpoint: pump settles the pause or the stop.
					if (error instanceof FinishHalted) return update();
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
		},
		stop() {
			if (state.kind === "stopping" || state.kind === "stopped" || state.kind === "finished") {
				return;
			}
			state = { kind: "stopping" };
			for (const flight of flights) flight.abort.abort();
			finishing?.abort();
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
	};
}
