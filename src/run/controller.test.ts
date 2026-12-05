import { expect, test } from "bun:test";
import type { Job, JobResult, RunController, RunOptions, RunSnapshot } from "../core/run.ts";
import { EngineError, type EngineErrorKind } from "../engines/engine.ts";
import { createRunController, type RunClock } from "./controller.ts";

type Gate = {
	job: Job;
	signal: AbortSignal;
	resolve: (result: JobResult) => void;
	reject: (error: unknown) => void;
};

const jobs = (n: number, estimateUsd = 0.01): Job[] =>
	Array.from({ length: n }, (_, i) => ({ id: `job:${i + 1}`, label: `job ${i + 1}`, estimateUsd }));

const options = (
	overrides: Partial<RunOptions<Job>> & Pick<RunOptions<Job>, "jobs" | "worker">,
) => ({
	concurrency: 2,
	budgetUsd: null,
	spentBeforeUsd: 0,
	primeFirst: false,
	maxAttempts: 2,
	...overrides,
});

const engineError = (kind: EngineErrorKind, retryAfterMs?: number) =>
	new EngineError(kind, `${kind} happened`, {
		engine: "claude-api",
		...(retryAfterMs !== undefined && { retryAfterMs }),
	});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// Flushes until the controller's snapshot satisfies `done`, failing after many rounds.
async function until(controller: RunController, done: (s: RunSnapshot) => boolean) {
	for (let i = 0; i < 200; i++) {
		if (done(controller.snapshot())) return;
		await flush();
	}
	throw new Error(`condition not reached: ${JSON.stringify(controller.snapshot().state)}`);
}

// A worker whose jobs stay open until the test settles them.
function gatedWorker() {
	const gates: Gate[] = [];
	const open = () => gates.filter((g) => !settledGates.has(g));
	const settledGates = new Set<Gate>();
	const worker = (job: Job, signal: AbortSignal) =>
		new Promise<JobResult>((resolve, reject) => {
			const gate: Gate = {
				job,
				signal,
				resolve: (r) => {
					settledGates.add(gate);
					resolve(r);
				},
				reject: (e) => {
					settledGates.add(gate);
					reject(e);
				},
			};
			signal.addEventListener("abort", () => gate.reject(engineError("aborted")), { once: true });
			gates.push(gate);
		});
	return { gates, open, worker };
}

// Asserts on every snapshot that each job is counted exactly once.
function watch(controller: RunController) {
	const seen: RunSnapshot[] = [];
	controller.subscribe((s) => {
		seen.push(s);
		const sum =
			s.pending + s.inFlight + s.done + s.flagged + s.refused + s.blocked + s.failed + s.aborted;
		expect(sum).toBe(s.total);
	});
	return seen;
}

const ok = (costUsd = 0.01): JobResult => ({ costUsd, costIsEstimate: false, mark: "done" });

test("an empty job list finishes at once", async () => {
	const controller = createRunController(options({ jobs: [], worker: async () => ok() }));
	const final = await controller.start();
	expect(final.state.kind).toBe("finished");
	expect(final.total).toBe(0);
});

test("never more than `concurrency` jobs in flight", async () => {
	let running = 0;
	let peak = 0;
	const controller = createRunController(
		options({
			jobs: jobs(12),
			concurrency: 3,
			worker: async () => {
				running += 1;
				peak = Math.max(peak, running);
				await Bun.sleep(1);
				running -= 1;
				return ok();
			},
		}),
	);
	const seen = watch(controller);
	const final = await controller.start();
	expect(final.state.kind).toBe("finished");
	expect(final.done).toBe(12);
	expect(peak).toBe(3);
	expect(Math.max(...seen.map((s) => s.inFlight))).toBe(3);
});

test("with primeFirst the second job starts only after the first has settled", async () => {
	const { gates, open, worker } = gatedWorker();
	const controller = createRunController(
		options({ jobs: jobs(5), concurrency: 3, primeFirst: true, worker }),
	);
	watch(controller);
	const run = controller.start();
	await flush();
	expect(gates).toHaveLength(1);
	await flush();
	expect(gates).toHaveLength(1);
	gates[0]?.resolve(ok());
	await flush();
	expect(gates).toHaveLength(4);
	while (open().length > 0) {
		for (const gate of open()) gate.resolve(ok());
		await flush();
	}
	expect((await run).done).toBe(5);
});

test("pause drains in-flight jobs, starts nothing new, and resume finishes every job once", async () => {
	const { gates, open, worker } = gatedWorker();
	const controller = createRunController(options({ jobs: jobs(6), concurrency: 2, worker }));
	watch(controller);
	const run = controller.start();
	await flush();
	expect(gates).toHaveLength(2);

	controller.pause();
	expect(controller.snapshot().state.kind).toBe("draining");
	for (const gate of open()) gate.resolve(ok());
	await until(controller, (s) => s.state.kind === "paused");
	expect(gates).toHaveLength(2);
	expect(controller.snapshot().done).toBe(2);
	await flush();
	expect(gates).toHaveLength(2);

	controller.resume();
	while (controller.snapshot().state.kind === "running") {
		for (const gate of open()) gate.resolve(ok());
		await flush();
	}
	const final = await run;
	expect(final.state.kind).toBe("finished");
	expect(final.done).toBe(6);
	const ids = gates.map((g) => g.job.id);
	expect(new Set(ids).size).toBe(6);
	expect(ids).toHaveLength(6);
});

test("stop aborts in-flight jobs and counts them as aborted", async () => {
	const { gates, worker } = gatedWorker();
	const controller = createRunController(options({ jobs: jobs(5), concurrency: 2, worker }));
	watch(controller);
	const run = controller.start();
	await flush();
	controller.stop();
	expect(gates.every((g) => g.signal.aborted)).toBe(true);
	const final = await run;
	expect(final.state.kind).toBe("stopped");
	expect(final.aborted).toBe(2);
	expect(final.done).toBe(0);
	expect(final.failed).toBe(0);
	expect(final.pending).toBe(3);
});

test("the budget guard pauses before spend exceeds the budget and counts earlier spend", async () => {
	const controller = createRunController(
		options({
			jobs: jobs(8, 1),
			concurrency: 1,
			budgetUsd: 5.5,
			spentBeforeUsd: 1,
			worker: async () => ok(1),
		}),
	);
	watch(controller);
	const run = controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	const paused = controller.snapshot();
	expect(paused.state).toEqual({
		kind: "paused",
		reason: { kind: "budget", spentUsd: 5, budgetUsd: 5.5 },
	});
	expect(paused.spentUsd).toBeLessThanOrEqual(5.5);
	expect(paused.done).toBe(4);

	controller.setBudget(100);
	controller.resume();
	const final = await run;
	expect(final.state.kind).toBe("finished");
	expect(final.done).toBe(8);
	expect(final.spentUsd).toBe(9);
});

for (const kind of ["credit-exhausted", "spend-limit", "auth"] as const) {
	test(`${kind} pauses the run, uses no attempt, and the job runs again after resume`, async () => {
		const calls: string[] = [];
		const controller = createRunController(
			options({
				jobs: jobs(3),
				concurrency: 1,
				maxAttempts: 1,
				worker: async (job) => {
					calls.push(job.id);
					if (job.id === "job:2" && calls.filter((id) => id === "job:2").length === 1) {
						throw engineError(kind);
					}
					return ok();
				},
			}),
		);
		watch(controller);
		const run = controller.start();
		await until(controller, (s) => s.state.kind === "paused");
		const paused = controller.snapshot();
		expect(paused.state).toEqual({
			kind: "paused",
			reason: { kind: "engine", error: kind, message: `${kind} happened` },
		});
		expect(paused.failed).toBe(0);
		expect(paused.pending).toBe(2);

		controller.resume();
		const final = await run;
		expect(final.state.kind).toBe("finished");
		expect(final.done).toBe(3);
		expect(final.failed).toBe(0);
		expect(calls).toEqual(["job:1", "job:2", "job:2", "job:3"]);
	});
}

test("rate-limited requeues the job, drops to one in flight, and waits retryAfterMs", async () => {
	let now = 1_000;
	const sleeps: { ms: number; wake: () => void }[] = [];
	const clock: RunClock = {
		now: () => now,
		sleep: (ms) => new Promise((resolve) => sleeps.push({ ms, wake: resolve })),
	};
	const { gates, open, worker } = gatedWorker();
	const controller = createRunController(
		options({ jobs: jobs(4), concurrency: 2, maxAttempts: 1, worker }),
		clock,
	);
	watch(controller);
	const run = controller.start();
	await flush();
	expect(gates.map((g) => g.job.id)).toEqual(["job:1", "job:2"]);

	gates[0]?.reject(engineError("rate-limited", 1_234));
	await flush();
	expect(sleeps.map((s) => s.ms)).toEqual([1_234]);
	expect(gates).toHaveLength(2);

	now += 1_234;
	sleeps[0]?.wake();
	await flush();
	// Effective concurrency is 1 and job 2 is still in flight, so nothing starts.
	expect(open().map((g) => g.job.id)).toEqual(["job:2"]);

	gates[1]?.resolve(ok());
	await flush();
	expect(open().map((g) => g.job.id)).toEqual(["job:1", "job:3"]);
	while (open().length > 0) {
		for (const gate of open()) gate.resolve(ok());
		await flush();
	}
	const final = await run;
	expect(final.state.kind).toBe("finished");
	expect(final.done).toBe(4);
	expect(final.failed).toBe(0);
});

test("transient errors fail a job after maxAttempts", async () => {
	let calls = 0;
	const controller = createRunController(
		options({
			jobs: jobs(1),
			maxAttempts: 2,
			worker: async () => {
				calls += 1;
				throw engineError("transient");
			},
		}),
	);
	watch(controller);
	const final = await controller.start();
	expect(final.state.kind).toBe("finished");
	expect(final.failed).toBe(1);
	expect(calls).toBe(2);
});

test("five failed jobs in a row pause the run with reason failures", async () => {
	const controller = createRunController(
		options({
			jobs: jobs(7),
			concurrency: 1,
			maxAttempts: 1,
			worker: async () => {
				throw new Error("boom");
			},
		}),
	);
	watch(controller);
	void controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	const paused = controller.snapshot();
	expect(paused.state).toEqual({
		kind: "paused",
		reason: { kind: "failures", consecutive: 5, lastMessage: "boom" },
	});
	expect(paused.failed).toBe(5);
	expect(paused.pending).toBe(2);
	controller.stop();
});

test("setConcurrency takes effect immediately", async () => {
	const { open, worker } = gatedWorker();
	const controller = createRunController(options({ jobs: jobs(6), concurrency: 1, worker }));
	watch(controller);
	const run = controller.start();
	await flush();
	expect(open()).toHaveLength(1);
	controller.setConcurrency(3);
	await flush();
	expect(open()).toHaveLength(3);
	expect(controller.snapshot().concurrency).toBe(3);
	while (open().length > 0) {
		for (const gate of open()) gate.resolve(ok());
		await flush();
	}
	expect((await run).done).toBe(6);
});

test("a job that resolves after stop counts as finished, not aborted", async () => {
	const { gates, worker } = gatedWorker();
	const controller = createRunController(options({ jobs: jobs(1), concurrency: 1, worker }));
	watch(controller);
	const run = controller.start();
	await flush();
	// The worker resolves (its row is committed), and stop lands before the controller settles it.
	gates[0]?.resolve({ costUsd: 0.1, costIsEstimate: false, mark: "done" });
	controller.stop();
	const final = await run;
	expect(final.done).toBe(1);
	expect(final.aborted).toBe(0);
	expect(final.runSpentUsd).toBeCloseTo(0.1);
});

test("spend recorded by a failed job counts toward the budget and the snapshot", async () => {
	let ledgerUsd = 0.5;
	const controller = createRunController({
		...options({
			jobs: jobs(4, 0.1),
			concurrency: 1,
			maxAttempts: 1,
			budgetUsd: 2.6,
			spentBeforeUsd: 0.5,
			worker: async () => {
				// The worker saves its answered call to the ledger, then the reply turns out invalid.
				ledgerUsd += 1;
				throw new Error("invalid reply");
			},
		}),
		recordedSpendUsd: () => ledgerUsd,
	});
	watch(controller);
	void controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	const paused = controller.snapshot();
	expect(paused.state).toEqual({
		kind: "paused",
		reason: { kind: "budget", spentUsd: 2.5, budgetUsd: 2.6 },
	});
	expect(paused.runSpentUsd).toBe(2);
	expect(paused.failed).toBe(2);
	controller.stop();
});

test("a failed attempt is retried before untouched jobs start", async () => {
	const calls: string[] = [];
	const controller = createRunController(
		options({
			jobs: jobs(7),
			concurrency: 1,
			maxAttempts: 2,
			worker: async (job) => {
				calls.push(job.id);
				throw new Error("bad request");
			},
		}),
	);
	watch(controller);
	void controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	expect(calls).toEqual(jobs(5).flatMap((job) => [job.id, job.id]));
	expect(controller.snapshot().pending).toBe(2);
	controller.stop();
});

test("finishing is true while the finisher runs, and false once the run ends", async () => {
	const seen: boolean[] = [];
	const controller = createRunController({
		...options({ jobs: jobs(1), worker: async () => ok() }),
		finisher: async () => {
			seen.push(controller.snapshot().finishing);
			return null;
		},
	});
	expect(controller.snapshot().finishing).toBe(false);
	const final = await controller.start();
	expect(seen).toEqual([true]);
	expect(final.finishing).toBe(false);
});

test("U57: a pause during a finisher call holds its next attempt; resume sends it", async () => {
	const calls: string[] = [];
	const controller = createRunController({
		...options({ jobs: jobs(1), worker: async () => ok() }),
		finisher: async (signal) => {
			for (const name of ["a", "b"]) {
				await controller.dispatch(signal, 0);
				calls.push(name);
				// The owner presses pause while call "a" is in flight.
				if (name === "a") controller.pause();
				await flush();
			}
			return null;
		},
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot()).toMatchObject({ state: { kind: "paused" }, finishing: true });
	expect(calls).toEqual(["a"]);

	controller.resume();
	const final = await running;
	expect(final.state.kind).toBe("finished");
	expect(calls).toEqual(["a", "b"]);
});

test("U57: a stop while a finisher attempt is held ends the run stopped with nothing sent", async () => {
	const calls: string[] = [];
	const controller = createRunController({
		...options({ jobs: jobs(1), worker: async () => ok() }),
		finisher: async (signal) => {
			for (const name of ["a", "b"]) {
				await controller.dispatch(signal, 0);
				calls.push(name);
				if (name === "a") controller.pause();
			}
			return null;
		},
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	controller.stop();
	expect((await running).state.kind).toBe("stopped");
	expect(calls).toEqual(["a"]);
});

test("U57: a job's retry held at dispatch lets the run pause, and resume finishes it", async () => {
	const attempts: number[] = [];
	const controller = createRunController(
		options({
			jobs: jobs(2),
			concurrency: 1,
			worker: async (_job, signal) => {
				for (const attempt of [1, 2]) {
					await controller.dispatch(signal, 0);
					attempts.push(attempt);
					if (attempts.length === 1) controller.pause();
				}
				return ok();
			},
		}),
	);
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	expect(controller.snapshot()).toMatchObject({ inFlight: 1, done: 0, pending: 1 });
	expect(attempts).toEqual([1]);
	controller.resume();
	expect(await running).toMatchObject({ state: { kind: "finished" }, done: 2 });
	expect(attempts).toEqual([1, 2, 1, 2]);
});

test("U57: an attempt the live budget cannot cover is held for budget until a raise and resume", async () => {
	const sent: string[] = [];
	const controller = createRunController({
		...options({ jobs: jobs(1), worker: async () => ok(0.01), budgetUsd: 0.05 }),
		finisher: async (signal) => {
			// 1.5 × $0.04 on top of $0.01 spent is over $0.05.
			await controller.dispatch(signal, 0.04);
			sent.push("judge");
			return null;
		},
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused");
	expect(controller.snapshot().state).toMatchObject({
		reason: { kind: "budget", budgetUsd: 0.05 },
	});
	expect(sent).toEqual([]);
	controller.setBudget(1);
	controller.resume();
	expect((await running).state.kind).toBe("finished");
	expect(sent).toEqual(["judge"]);
});

test("U42: a pause while the last job drains leaves the finisher for resume", async () => {
	const { worker, gates } = gatedWorker();
	let finished = 0;
	const controller = createRunController({
		...options({ jobs: jobs(1), worker }),
		finisher: async () => {
			finished += 1;
			return null;
		},
	});
	const running = controller.start();
	await until(controller, (s) => s.inFlight === 1);
	controller.pause();
	gates[0]?.resolve(ok());
	await until(controller, (s) => s.state.kind !== "draining");
	expect(controller.snapshot().state.kind).toBe("paused");
	expect(finished).toBe(0);
	controller.resume();
	expect((await running).state.kind).toBe("finished");
	expect(finished).toBe(1);
});

test("U50: a job expected to cost nothing reserves nothing, so the budget does not hold it back", async () => {
	const controller = createRunController(
		options({
			jobs: [
				{ id: "raw:1", label: "ch 1", estimateUsd: 0.01 },
				{ id: "raw:2", label: "ch 2", estimateUsd: 0 },
			],
			concurrency: 1,
			budgetUsd: 0.02,
			worker: async (job) => ok(job.estimateUsd),
		}),
	);
	void controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot()).toMatchObject({ state: { kind: "finished" }, done: 2 });
});

test("U60: local jobs that cost nothing finish when earlier spend is over the budget", async () => {
	const controller = createRunController(
		options({
			jobs: jobs(2, 0),
			concurrency: 1,
			budgetUsd: 1,
			spentBeforeUsd: 5,
			worker: async () => ({ costUsd: 0, costIsEstimate: false, mark: "blocked" }),
		}),
	);
	void controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot()).toMatchObject({ state: { kind: "finished" }, blocked: 2 });
});

test("U66: a job's fallback attempt reserves its own estimate, so the cap holds it", async () => {
	// The primary is priced at $0.001 and refuses; its charge is booked before the fallback asks.
	let ledgerUsd = 0;
	const sent: string[] = [];
	const controller = createRunController({
		...options({
			jobs: jobs(1, 0.001),
			budgetUsd: 0.01,
			worker: async (_job, signal) => {
				await controller.dispatch(signal, 0.001);
				sent.push("primary");
				ledgerUsd += 0.001;
				// The fallback is priced at $0.01: 1.5 × $0.01 on top of $0.001 spent is over $0.01.
				await controller.dispatch(signal, 0.01);
				sent.push("fallback");
				ledgerUsd += 0.01;
				return ok(0.011);
			},
		}),
		recordedSpendUsd: () => ledgerUsd,
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot().state).toMatchObject({ kind: "paused", reason: { kind: "budget" } });
	expect(sent).toEqual(["primary"]);
	controller.stop();
	expect((await running).state.kind).toBe("stopped");
	expect(sent).toEqual(["primary"]);
});

test("U66: an attempt's reserve counts against the other jobs while it is in flight", async () => {
	const sent: string[] = [];
	const { worker: gated, gates } = gatedWorker();
	const controller = createRunController(
		options({
			jobs: jobs(2, 0.001),
			concurrency: 2,
			budgetUsd: 0.02,
			worker: async (job, signal) => {
				// Job 1's attempt is priced at $0.01 (reserve $0.015); job 2's then cannot fit.
				await controller.dispatch(signal, job.id === "job:1" ? 0.01 : 0.004);
				sent.push(job.id);
				return gated(job, signal);
			},
		}),
	);
	const running = controller.start();
	// Job 1 is still in flight, so the run drains for budget with job 2's attempt held.
	await until(controller, (s) => s.state.kind === "draining" || sent.length === 2);
	expect(controller.snapshot().state).toMatchObject({
		kind: "draining",
		reason: { kind: "budget" },
	});
	expect(sent).toEqual(["job:1"]);
	gates[0]?.resolve(ok(0.001));
	await until(controller, (s) => s.state.kind === "paused");
	controller.stop();
	await running;
	expect(sent).toEqual(["job:1"]);
});

test("U67: a pause from a listener during dispatch holds that attempt", async () => {
	const sent: string[] = [];
	let armed = false;
	const controller = createRunController(
		options({
			jobs: jobs(1),
			worker: async (_job, signal) => {
				// After the launch's own snapshot, so only the dispatch's snapshot sees it.
				await Promise.resolve();
				armed = true;
				await controller.dispatch(signal, 0);
				sent.push("call");
				return ok();
			},
		}),
	);
	// The owner presses Pause as the dispatch publishes its snapshot.
	controller.subscribe(() => {
		if (armed) {
			armed = false;
			controller.pause();
		}
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot().state.kind).toBe("paused");
	expect(sent).toEqual([]);
	controller.stop();
	expect((await running).state.kind).toBe("stopped");
	expect(sent).toEqual([]);
});

test("U73: a dispatched attempt keeps the reserve its chapters' measured cost sets, so the cap holds", async () => {
	// Astra's run: chapters estimated at $0.008 cost about $0.044 each, two at a time, under $0.125389.
	const costs = [0.044251, 0.044251, 0.039445];
	let ledgerUsd = 0;
	const sent: string[] = [];
	const controller = createRunController({
		...options({
			jobs: jobs(3, 0.008),
			concurrency: 2,
			primeFirst: true,
			budgetUsd: 0.125389,
			worker: async (job, signal) => {
				await controller.dispatch(signal, 0.008);
				const costUsd = costs[sent.length] ?? 0;
				sent.push(job.id);
				ledgerUsd += costUsd;
				return ok(costUsd);
			},
		}),
		recordedSpendUsd: () => ledgerUsd,
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot().state).toMatchObject({ kind: "paused", reason: { kind: "budget" } });
	expect(sent).toEqual(["job:1", "job:2"]);
	expect(ledgerUsd).toBeCloseTo(0.088502, 6);
	controller.stop();
	expect((await running).state.kind).toBe("stopped");
	expect(ledgerUsd).toBeLessThanOrEqual(0.125389);
});

test("U73: a fallback dearer than the measured chapter cost still reserves its own estimate", async () => {
	// Chapter 1 measured $0.01; chapter 2's fallback is priced at $0.05, so 1.5 × $0.05 holds.
	let ledgerUsd = 0;
	const sent: string[] = [];
	const controller = createRunController({
		...options({
			jobs: jobs(2, 0.001),
			concurrency: 1,
			budgetUsd: 0.08,
			worker: async (job, signal) => {
				await controller.dispatch(signal, 0.001);
				sent.push(`${job.id} primary`);
				if (job.id === "job:1") {
					ledgerUsd += 0.01;
					return ok(0.01);
				}
				await controller.dispatch(signal, 0.05);
				sent.push(`${job.id} fallback`);
				ledgerUsd += 0.05;
				return ok(0.05);
			},
		}),
		recordedSpendUsd: () => ledgerUsd,
	});
	const running = controller.start();
	await until(controller, (s) => s.state.kind === "paused" || s.state.kind === "finished");
	expect(controller.snapshot().state).toMatchObject({ kind: "paused", reason: { kind: "budget" } });
	expect(sent).toEqual(["job:1 primary", "job:2 primary"]);
	controller.stop();
	await running;
	expect(sent).toEqual(["job:1 primary", "job:2 primary"]);
});
