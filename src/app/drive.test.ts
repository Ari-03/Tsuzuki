import { afterEach, describe, expect, test } from "bun:test";
import type { Job, JobResult, RunController, RunSnapshot, Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { EngineProvider } from "../engines/engine.ts";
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
	finish?: () => Promise<void>;
};

/** A step whose jobs each make one translate call through the provider driveStep hands it. */
function scriptedStep(workspace: Workspace, script: Script) {
	return (_runId: number, engines: EngineProvider): Step<TestJob> => {
		const generation = workspace.store.clearance();
		const choice = workspace.config.translate;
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
				const availability = engines(choice.engine);
				if (availability.kind === "unavailable") throw new Error(availability.reason);
				const result = await availability.engine.complete(
					{
						purpose: "translate",
						model: choice.model,
						effort: choice.effort,
						thinking: choice.thinking,
						prefix: "",
						body: `chapter ${job.index}`,
						json: null,
						maxOutputTokens: 100,
						cacheTtl: "short",
						generation,
						subjects: [],
					},
					signal,
				);
				return { costUsd: result.costUsd, mark: script.mark?.(job) ?? "done" };
			},
			...(script.finish && { finish: script.finish }),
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
});
