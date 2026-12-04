import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Job, JobResult, PauseReason, RunController, RunSnapshot, Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { ChapterNotes } from "../core/types.ts";
import { EngineError, type EngineProvider } from "../engines/engine.ts";
import { createFakeEngine } from "../engines/fake.ts";
import { oneToOneBook, tempWorkspace } from "../knowledge/test-books.ts";
import { type DriveOptions, driveStep, FinishFailed, type JobOutcome } from "./drive.ts";

type TestJob = Job & { index: number };

/** What a test job does before and after its one engine call. */
type Script = {
	jobs: number;
	/** Runs before the call; may throw to fail the attempt. */
	before?: (job: TestJob) => void;
	mark?: (job: TestJob) => JobResult["mark"];
	/** `call` makes one paid call through the provider driveStep handed the step. */
	finish?: (signal: AbortSignal, call: (signal: AbortSignal) => Promise<unknown>) => Promise<void>;
};

/** A step whose jobs each make one translate call through the provider driveStep hands it. */
function scriptedStep(workspace: Workspace, script: Script) {
	return (_runId: number, engines: EngineProvider): Step<TestJob> => {
		const generation = workspace.store.clearance();
		const choice = workspace.config.translate;
		const call = (body: string, signal: AbortSignal) => {
			const availability = engines(choice.engine);
			if (availability.kind === "unavailable") throw new Error(availability.reason);
			return availability.engine.complete(
				{
					purpose: "translate",
					model: choice.model,
					effort: choice.effort,
					thinking: choice.thinking,
					prefix: "",
					body,
					json: null,
					maxOutputTokens: 100,
					cacheTtl: "short",
					generation,
					subjects: [],
				},
				signal,
			);
		};
		const { finish } = script;
		return {
			jobs: Array.from({ length: script.jobs }, (_, i) => ({
				id: `raw:${i + 1}`,
				label: `ch ${i + 1}`,
				estimateUsd: 0.001,
				index: i + 1,
			})),
			primeFirst: false,
			async worker(job, signal) {
				script.before?.(job);
				const result = await call(`chapter ${job.index}`, signal);
				return {
					costUsd: result.costUsd,
					costIsEstimate: result.costIsEstimate,
					mark: script.mark?.(job) ?? "done",
				};
			},
			...(finish && {
				finish: (signal: AbortSignal) => finish(signal, (s) => call("finish", s)),
			}),
		};
	};
}

let cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups) cleanup();
	cleanups = [];
});

/** A temp workspace with a 3-chapter 1:1 book, and fake engines that take `delayMs` per call. */
function setup(delayMs = 5) {
	const { workspace, cleanup } = tempWorkspace("zh");
	cleanups.push(cleanup);
	oneToOneBook(workspace, 3);
	const fake = createFakeEngine({ delayMs });
	const engines: EngineProvider = () => ({ kind: "ready", engine: fake });
	return { workspace, engines, fake };
}

/** Options for a run that records what driveStep reports. */
function recorder(
	workspace: Workspace,
	engines: EngineProvider,
	overrides: Partial<DriveOptions<TestJob>> = {},
) {
	const jobs: { label: string; result: JobOutcome }[] = [];
	const warnings: string[] = [];
	const options: DriveOptions<TestJob> = {
		workspace,
		engines,
		command: "translate",
		concurrency: 1,
		endOnPause: () => false,
		onJob: (job, result) => jobs.push({ label: job.label, result }),
		warn: (line) => warnings.push(line),
		...overrides,
	};
	return { options, jobs, warnings };
}

/** An `attach` that pauses after the first saved job and records the states it sees. */
function pauseAfterFirst(onPaused: (controller: RunController) => void) {
	const states: string[] = [];
	const attach: NonNullable<DriveOptions<TestJob>["attach"]> = (controller) => {
		let asked = false;
		let paused = false;
		const unsubscribe = controller.subscribe((snapshot: RunSnapshot) => {
			states.push(snapshot.state.kind);
			if (!asked && snapshot.done >= 1) {
				asked = true;
				// Like a button press: outside the controller's own update.
				queueMicrotask(() => controller.pause());
			}
			if (!paused && snapshot.state.kind === "paused") {
				paused = true;
				queueMicrotask(() => onPaused(controller));
			}
		});
		return unsubscribe;
	};
	return { attach, states };
}

describe("driveStep", () => {
	test("a user pause stays in the process when endOnPause is false, and resume finishes the run", async () => {
		const { workspace, engines } = setup();
		const { attach, states } = pauseAfterFirst((controller) => {
			expect(controller.snapshot().state.kind).toBe("paused");
			controller.resume();
		});
		const reasons: string[] = [];
		const { options } = recorder(workspace, engines, {
			attach,
			endOnPause: (reason) => {
				reasons.push(reason.kind);
				return false;
			},
		});
		const outcome = await driveStep(scriptedStep(workspace, { jobs: 4 }), options);
		expect(outcome.kind).toBe("finished");
		expect(outcome.snapshot.done).toBe(4);
		expect(states).toContain("paused");
		expect(reasons).toEqual(["user"]);
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("finished");
	});

	test("a user pause ends the run as paused when endOnPause is true", async () => {
		const { workspace, engines } = setup();
		const { attach } = pauseAfterFirst(() => {});
		const { options } = recorder(workspace, engines, { attach, endOnPause: () => true });
		const outcome = await driveStep(scriptedStep(workspace, { jobs: 4 }), options);
		expect(outcome.kind).toBe("paused");
		if (outcome.kind !== "paused") return;
		expect(outcome.reason).toEqual({ kind: "user" });
		expect(outcome.snapshot.done).toBeGreaterThanOrEqual(1);
		expect(outcome.snapshot.done).toBeLessThan(4);
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("paused");
	});

	test("a clearance-changed pause ends the run even when endOnPause is false", async () => {
		const { workspace, engines, fake } = setup();
		const before = workspace.store.clearance();
		const states: string[] = [];
		const { options } = recorder(workspace, engines, {
			endOnPause: () => false,
			attach: (controller) => controller.subscribe((s) => states.push(s.state.kind)),
		});
		const step = scriptedStep(workspace, {
			jobs: 4,
			before: (job) => {
				// Merging two groups moves the generation, so this job's request is now stale.
				if (job.index === 2) {
					workspace.store.saveAlignment([
						{ raw: { from: 1, to: 2 }, human: { from: 1, to: 2 }, confidence: 1, method: "manual" },
						{ raw: { from: 3, to: 3 }, human: { from: 3, to: 3 }, confidence: 1, method: "manual" },
					]);
				}
			},
		});
		const outcome = await driveStep(step, options);
		expect(workspace.store.clearance()).toBeGreaterThan(before);
		expect(outcome.kind).toBe("paused");
		if (outcome.kind !== "paused") return;
		expect(outcome.reason).toMatchObject({ kind: "engine", error: "clearance-changed" });
		expect(outcome.snapshot.done).toBe(1);
		// The gate refused the stale request without calling the engine.
		expect(fake.calls).toHaveLength(1);
		// `attach` sees the pause but not the stop that ends the run.
		expect(states.at(-1)).toBe("paused");
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("paused");
	});

	test("onJob reports each saved job with its mark and each job that used up its attempts", async () => {
		const { workspace, engines } = setup(3);
		const { options, jobs } = recorder(workspace, engines, { concurrency: 3 });
		const step = scriptedStep(workspace, {
			jobs: 8,
			before: (job) => {
				if (job.index === 3 || job.index === 6) throw new Error(`boom ${job.index}`);
			},
			mark: (job) => (job.index === 5 ? "flagged" : "done"),
		});
		const outcome = await driveStep(step, options);
		expect(outcome.kind).toBe("finished");
		const saved = jobs.filter((j) => j.result.kind === "saved");
		const failed = jobs.filter((j) => j.result.kind === "failed");
		expect(saved.map((j) => j.label).sort()).toEqual(
			["ch 1", "ch 2", "ch 4", "ch 5", "ch 7", "ch 8"].sort(),
		);
		expect(saved.find((j) => j.label === "ch 5")?.result).toMatchObject({ mark: "flagged" });
		expect(saved.find((j) => j.label === "ch 1")?.result).toMatchObject({ mark: "done" });
		for (const { result } of saved) {
			if (result.kind === "saved") expect(result.costUsd).toBeGreaterThan(0);
		}
		expect(failed.map((j) => j.label).sort()).toEqual(["ch 3", "ch 6"]);
		expect(failed.find((j) => j.label === "ch 3")?.result).toEqual({
			kind: "failed",
			message: "boom 3",
		});
		expect(outcome.snapshot.failed).toBe(2);
		expect(outcome.failures.map((f) => f.label).sort()).toEqual(["ch 3", "ch 6"]);
	});

	test("attach gets the run id and its detach runs once", async () => {
		const { workspace, engines } = setup();
		const seen: number[] = [];
		let detached = 0;
		const { options } = recorder(workspace, engines, {
			attach: (_controller, run) => {
				seen.push(run.runId);
				expect(run.meter()).toEqual({ cacheShare: null, hasEstimate: false });
				return () => {
					detached += 1;
				};
			},
		});
		const outcome = await driveStep(scriptedStep(workspace, { jobs: 2 }), options);
		expect(seen).toEqual([outcome.runId]);
		expect(detached).toBe(1);
		const run = workspace.store.listRuns().find((r) => r.id === outcome.runId);
		expect(run?.command).toBe("translate");
		expect(run?.outcome).toBe("finished");
	});

	test("a stop closes the run row as stopped", async () => {
		const { workspace, engines } = setup(20);
		const { options } = recorder(workspace, engines, {
			concurrency: 2,
			attach: (controller) =>
				controller.subscribe((s) => {
					if (s.done >= 1 && s.state.kind === "running") queueMicrotask(() => controller.stop());
				}),
		});
		const outcome = await driveStep(scriptedStep(workspace, { jobs: 6 }), options);
		expect(outcome.kind).toBe("stopped");
		expect(outcome.snapshot.done).toBeLessThan(6);
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("stopped");
	});

	test("an error from finish is rethrown with the failed jobs and the run row says error", async () => {
		const { workspace, engines } = setup();
		const { options } = recorder(workspace, engines);
		const step = scriptedStep(workspace, {
			jobs: 3,
			before: (job) => {
				if (job.index === 2) throw new Error("bad chapter");
			},
			finish: async () => {
				throw new Error("finish broke");
			},
		});
		const error = await driveStep(step, options).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(FinishFailed);
		if (!(error instanceof FinishFailed)) return;
		expect(error.message).toBe("finish broke");
		expect(error.cause).toBeInstanceOf(Error);
		expect(error.failures).toEqual([{ label: "ch 2", message: "bad chapter" }]);
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("error");
	});

	test("finish runs inside the run: it is still running, and stop aborts it and ends the run stopped", async () => {
		const { workspace, engines } = setup();
		const controllers: RunController[] = [];
		const { options } = recorder(workspace, engines, {
			attach: (controller) => {
				controllers.push(controller);
				return () => {};
			},
		});
		const entered = Promise.withResolvers<void>();
		const aborted: boolean[] = [];
		const step = scriptedStep(workspace, {
			jobs: 2,
			finish: async (signal) => {
				entered.resolve();
				// Held open like a slow judge call, until stopped (or a while passed).
				await new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => resolve(), { once: true });
					setTimeout(resolve, 300);
				});
				aborted.push(signal.aborted);
				if (signal.aborted) throw new Error("aborted");
			},
		});
		const running = driveStep(step, options);
		await entered.promise;
		const [controller] = controllers;
		expect(controller?.snapshot().state.kind).toBe("running");
		controller?.stop();
		const outcome = await running;
		expect(aborted).toEqual([true]);
		expect(outcome.kind).toBe("stopped");
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("stopped");
	});

	test("U57: a pause during a finishing call holds the next one; resume sends it, finish runs once", async () => {
		const { workspace, engines, fake } = setup();
		const states: string[] = [];
		const controllers: RunController[] = [];
		const { options } = recorder(workspace, engines, {
			attach: (controller) => {
				controllers.push(controller);
				return controller.subscribe((s) => {
					states.push(s.state.kind);
					if (s.state.kind === "paused") queueMicrotask(() => controller.resume());
				});
			},
		});
		let finishes = 0;
		const step = scriptedStep(workspace, {
			jobs: 2,
			finish: async (signal, call) => {
				finishes += 1;
				const first = call(signal);
				// Pressed while the first finishing call is in flight, on the first pass only.
				if (finishes === 1) controllers.at(0)?.pause();
				await first;
				await call(signal);
			},
		});
		const outcome = await driveStep(step, options);
		expect(outcome.kind).toBe("finished");
		expect(states).toContain("paused");
		expect(finishes).toBe(1);
		// Two jobs, then the two finishing calls: the second was held through the pause.
		expect(fake.calls).toHaveLength(2 + 2);
	});

	test("a budget a finishing call cannot fit pauses the run; a new budget and resume send it", async () => {
		const { workspace, engines, fake } = setup();
		const reasons: string[] = [];
		let budgetSet = false;
		const { options } = recorder(workspace, engines, {
			endOnPause: (reason) => {
				reasons.push(reason.kind);
				return false;
			},
			attach: (controller) =>
				controller.subscribe((s) => {
					// Once every job is through: a cap of $0, which no finishing call fits under.
					if (!budgetSet && s.done === 2) {
						budgetSet = true;
						controller.setBudget(0);
					}
					if (s.state.kind === "paused" && s.state.reason.kind === "budget") {
						queueMicrotask(() => {
							controller.setBudget(null);
							controller.resume();
						});
					}
				}),
		});
		let finishes = 0;
		const step = scriptedStep(workspace, {
			jobs: 2,
			finish: async (signal, call) => {
				finishes += 1;
				await call(signal);
			},
		});
		const outcome = await driveStep(step, options);
		expect(reasons).toEqual(["budget"]);
		expect(finishes).toBe(1);
		// The finishing call was held before it reached the engine, then sent once.
		expect(fake.calls).toHaveLength(3);
		expect(outcome.kind).toBe("finished");
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("finished");
	});

	test("a budget set on the attached controller is in tsuzuki.json at once; a negative one is refused", async () => {
		const { workspace, engines } = setup();
		const onDisk = () => {
			const config: { budgetUsd: number | null } = JSON.parse(
				readFileSync(workspace.paths.config, "utf8"),
			);
			return config.budgetUsd;
		};
		const seen: (number | null)[] = [];
		const { options } = recorder(workspace, engines, {
			attach: (controller) => {
				controller.setBudget(5);
				seen.push(onDisk(), controller.snapshot().budgetUsd);
				expect(() => controller.setBudget(-1)).toThrow("zero or more");
				seen.push(onDisk(), controller.snapshot().budgetUsd);
				return () => {};
			},
		});
		const outcome = await driveStep(scriptedStep(workspace, { jobs: 1 }), options);
		expect(seen).toEqual([5, 5, 5, 5]);
		expect(outcome.snapshot.budgetUsd).toBe(5);
	});
});

describe("round 3", () => {
	test("U25: a finish that resolves after the generation moved ends the run paused, not finished", async () => {
		const { workspace, engines } = setup();
		const notes: ChapterNotes = {
			rawIndex: 1,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: false },
			model: "claude-haiku-5-5",
			generation: workspace.store.clearance(),
			promptHash: null,
		};
		workspace.store.saveNotes(notes);
		const { options } = recorder(workspace, engines);
		const step = scriptedStep(workspace, {
			jobs: 2,
			// Flags clean notes, which raises the generation, and resolves.
			finish: async () => {
				workspace.store.saveNotes({
					...notes,
					contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
				});
			},
		});
		const outcome = await driveStep(step, options);
		expect(outcome).toMatchObject({
			kind: "paused",
			reason: { kind: "engine", error: "clearance-changed" },
		});
		expect(workspace.store.listRuns().at(-1)?.outcome).toBe("paused");
	});

	test.each(["credit-exhausted", "auth"] as const)(
		"U26: %s thrown in finish pauses the run; resume runs finish again and the run finishes",
		async (kind) => {
			const { workspace, engines } = setup();
			const reasons: PauseReason[] = [];
			const { options } = recorder(workspace, engines, {
				endOnPause: (reason) => {
					reasons.push(reason);
					return false;
				},
				attach: (controller) =>
					controller.subscribe((s) => {
						if (s.state.kind === "paused") queueMicrotask(() => controller.resume());
					}),
			});
			let finishes = 0;
			const step = scriptedStep(workspace, {
				jobs: 2,
				finish: async () => {
					finishes += 1;
					if (finishes === 1)
						throw new EngineError(kind, "the provider said no", { engine: "claude-api" });
				},
			});
			const outcome = await driveStep(step, options);
			expect(reasons).toEqual([{ kind: "engine", error: kind, message: "the provider said no" }]);
			expect(finishes).toBe(2);
			expect(outcome.kind).toBe("finished");
		},
	);

	test("U26: a pausing error in finish ends the run paused when nobody can resume", async () => {
		const { workspace, engines } = setup();
		const { options } = recorder(workspace, engines, { endOnPause: () => true });
		const step = scriptedStep(workspace, {
			jobs: 1,
			finish: async () => {
				throw new EngineError("credit-exhausted", "no credit", { engine: "claude-api" });
			},
		});
		const outcome = await driveStep(step, options);
		expect(outcome).toMatchObject({
			kind: "paused",
			reason: { kind: "engine", error: "credit-exhausted" },
		});
	});

	test("U35: onJob says when a saved job was priced by estimate", async () => {
		const { workspace } = setup();
		const fake = createFakeEngine({ id: "claude-plan" });
		const { options, jobs } = recorder(workspace, () => ({ kind: "ready", engine: fake }));
		await driveStep(scriptedStep(workspace, { jobs: 2 }), options);
		expect(jobs.map((j) => j.result)).toEqual([
			{ kind: "saved", mark: "done", costUsd: expect.any(Number), costIsEstimate: true },
			{ kind: "saved", mark: "done", costUsd: expect.any(Number), costIsEstimate: true },
		]);
	});
});
