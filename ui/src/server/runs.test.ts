import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	FAKE_ENGINE_META_KEY,
	lockStatus,
	planTranslate,
	type RunRequest,
} from "../../../src/app/index.ts";
import type { Workspace } from "../../../src/core/store.ts";
import { isClean } from "../../../src/core/types.ts";
import type { EngineProvider, EngineRequest } from "../../../src/engines/engine.ts";
import { createFakeEngine, type FakeReply } from "../../../src/engines/fake.ts";
import { STYLE_SCHEMA } from "../../../src/knowledge/index.ts";
import { openWorkspace, withManagedFiles } from "../../../src/store/index.ts";
import {
	fakeEngines,
	makeFixtures,
	prepareNovel,
	reply,
	tsuzuki,
} from "../../../tests/e2e/helpers.ts";
import { runRequest, translateRequest } from "../api/schemas.ts";
import type { NovelEvent, RunEnd } from "../shared/events.ts";
import { novelDir } from "./library.ts";
import { type ControlTarget, createRunManager, type RunManager } from "./runs.ts";

const NOVEL = "novel"; // the folder makeFixtures puts the novel in, inside its temp root

// `PlanChanged`'s sentence (src/app/runs.ts); P4 shows it as planChangedText.
const PLAN_CHANGED =
	"What this run would send has changed since you confirmed it. Look at the numbers again, then start.";

/** Opens the novel in `dir` without the lock, runs `view` and closes it. */
function read<T>(dir: string, view: (workspace: Workspace) => T): T {
	const workspace = openWorkspace(dir);
	try {
		return view(workspace);
	} finally {
		workspace.close();
	}
}

let managers: RunManager[] = [];
let cleanups: (() => void)[] = [];
afterEach(async () => {
	// Runs end (and close their workspaces) before the folders go.
	await Promise.all(managers.map((runs) => runs.shutdown("abort")));
	for (const cleanup of cleanups.reverse()) cleanup();
	managers = [];
	cleanups = [];
});

/** Fake engines that take 30 ms per call and bill by the price table; `respond` defaults to the test book. */
function slowEngines(respond: (request: EngineRequest) => FakeReply = (r) => reply("zh", r)) {
	const fake = createFakeEngine({ delayMs: 30, respond });
	const engines: EngineProvider = () => ({ kind: "ready", engine: fake });
	return { fake, engines };
}

/** A zh test book taken through prepass, and a manager over its library with `engines`. */
async function setup(engines: EngineProvider = slowEngines().engines, snapshotMs?: number) {
	const { root, novel, cleanup } = await prepareNovel("zh", fakeEngines("zh").engines);
	cleanups.push(cleanup);
	const runs = createRunManager({
		novelDir: (id) => novelDir(id, root),
		engines: () => engines,
		...(snapshotMs !== undefined && { snapshotMs }),
	});
	managers.push(runs);
	const events: NovelEvent[] = [];
	runs.subscribe(NOVEL, (event) => events.push(event));
	return { root, dir: novel, runs, events };
}

/** Translate the three untranslated chapters (11 to 13) one at a time unless `concurrency` says otherwise. */
const translate = (
	concurrency = 1,
	budgetUsd?: number,
): Extract<RunRequest, { command: "translate" }> => ({
	command: "translate",
	range: null,
	limit: null,
	retryFlagged: false,
	retryRefused: false,
	run: { concurrency, ...(budgetUsd !== undefined && { budgetUsd }) },
});

/** Polls `check` every 5 ms until it is true. */
async function until(check: () => boolean, ms = 5000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

/** The `end` events seen so far. */
const ends = (events: NovelEvent[]) =>
	events.flatMap((event) => (event.type === "end" ? [event.end] : []));

/** Waits for the `n`th end event and returns it. */
async function nthEnd(events: NovelEvent[], n = 1): Promise<RunEnd> {
	await until(() => ends(events).length >= n);
	const end = ends(events)[n - 1];
	if (!end) throw new Error("no end event");
	return end;
}

/** Starts `request` and waits for its run's end. */
async function runToEnd(runs: RunManager, events: NovelEvent[], request: RunRequest) {
	const before = ends(events).length;
	await runs.start(NOVEL, request);
	return nthEnd(events, before + 1);
}

/** Snapshot states in the order their events arrived. */
const states = (events: NovelEvent[]) =>
	events.flatMap((event) =>
		event.type === "snapshot" && event.activity.kind === "run"
			? [event.activity.snapshot.state.kind]
			: [],
	);

const runSnapshot = (runs: RunManager) => {
	const activity = runs.activity(NOVEL);
	return activity?.kind === "run" ? activity.snapshot : null;
};

/** The target of a button press on the run going now. */
const thisRun = (runs: RunManager): ControlTarget => {
	const activity = runs.activity(NOVEL);
	if (activity?.kind !== "run") throw new Error("no live run");
	return { kind: "run", runId: activity.runId };
};

const translated = (dir: string, rawIndex: number) => {
	const workspace = openWorkspace(dir);
	try {
		return workspace.store.latestTranslation(rawIndex, "translate")?.status ?? null;
	} finally {
		workspace.close();
	}
};

describe("run manager", () => {
	test("start resolves with a live run, refuses a second start and holds the lock", async () => {
		const { dir, runs, events } = await setup();
		expect(events[0]?.type).toBe("hello");
		await runs.start(NOVEL, translate());
		const activity = runs.activity(NOVEL);
		expect(activity?.kind).toBe("run");
		if (activity?.kind !== "run") return;
		expect(activity.runId).toBeGreaterThan(0);
		expect(activity.choice.engine).toBe("claude-api");
		await expect(runs.start(NOVEL, translate())).rejects.toThrow(
			"A translate run is already going for this novel.",
		);
		const lock = lockStatus(dir);
		expect(lock?.pid).toBe(process.pid);
		expect(lock?.command).toBe("translate from the web UI");
		expect((await nthEnd(events)).outcome).toBe("finished");
	});

	test("a lock held by another live process refuses start with the store's sentence", async () => {
		const { dir, runs, events } = await setup();
		const lock = { pid: process.ppid, command: "translate", startedAt: new Date().toISOString() };
		writeFileSync(join(dir, "tsuzuki.lock"), `${JSON.stringify(lock)}\n`);
		await expect(runs.start(NOVEL, translate())).rejects.toThrow(
			/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\./,
		);
		expect(runs.activity(NOVEL)).toBeNull();
		expect(lockStatus(dir)?.pid).toBe(process.ppid);
		expect(events.map((event) => event.type)).toEqual(["hello"]);
	});

	test("pause drains: running, draining, paused; the chapter in flight is saved; the lock stays", async () => {
		const { dir, runs, events } = await setup();
		await runs.start(NOVEL, translate());
		await until(() => runSnapshot(runs)?.inFlight === 1);
		runs.control(NOVEL, thisRun(runs), { action: "pause" });
		await until(() => runSnapshot(runs)?.state.kind === "paused");
		expect(states(events)).toEqual(["running", "draining", "paused"]);
		const snapshot = runSnapshot(runs);
		expect(snapshot?.done).toBe(1);
		expect(snapshot?.inFlight).toBe(0);
		expect(snapshot?.pending).toBe(2);
		expect(translated(dir, 11)).toBe("done");
		expect(lockStatus(dir)?.command).toBe("translate from the web UI");
		expect(ends(events)).toHaveLength(0);
	});

	test("resume finishes the same run and releases the lock", async () => {
		const { dir, runs, events } = await setup();
		await runs.start(NOVEL, translate());
		const runId = runIdOf(runs);
		await until(() => runSnapshot(runs)?.inFlight === 1);
		runs.control(NOVEL, thisRun(runs), { action: "pause" });
		await until(() => runSnapshot(runs)?.state.kind === "paused");
		runs.control(NOVEL, thisRun(runs), { action: "resume" });
		const end = await nthEnd(events);
		expect(end.outcome).toBe("finished");
		expect(end.runId).toBe(runId);
		if (end.outcome !== "finished") return;
		expect(end.snapshot.done).toBe(3);
		expect(end.lines.some((line) => line.startsWith("EPUB: "))).toBe(true);
		expect(lockStatus(dir)).toBeNull();
		expect(runs.activity(NOVEL)).toBeNull();
	});

	test("stop counts the aborted chapter, releases the lock, and a new start sends only unsaved chapters", async () => {
		const { fake, engines } = slowEngines();
		const { dir, runs, events } = await setup(engines);
		await runs.start(NOVEL, translate());
		await until(() => {
			const snapshot = runSnapshot(runs);
			return snapshot !== null && snapshot.done === 1 && snapshot.inFlight === 1;
		});
		runs.control(NOVEL, thisRun(runs), { action: "stop" });
		const stopped = await nthEnd(events);
		expect(stopped.outcome).toBe("stopped");
		if (stopped.outcome !== "stopped") return;
		expect(stopped.snapshot.aborted).toBe(1);
		expect(stopped.snapshot.done).toBe(1);
		expect(lockStatus(dir)).toBeNull();

		const sentFor = (chapter: number) =>
			fake.calls.filter(
				(call) =>
					call.purpose === "translate" &&
					call.body.includes(`## Chapter to translate\n\n第${chapter}章`),
			).length;
		expect(sentFor(11)).toBe(1);
		const again = await runToEnd(runs, events, translate());
		expect(again.outcome).toBe("finished");
		if (again.outcome !== "finished") return;
		expect(again.snapshot.total).toBe(2);
		expect(sentFor(11)).toBe(1);
		expect(translated(dir, 13)).toBe("done");
	});

	test("a budget pause continues after a new budget and resume, and the budget is saved", async () => {
		const { dir, runs, events } = await setup();
		const spent = (() => {
			const workspace = openWorkspace(dir);
			try {
				return workspace.store.totalSpendUsd();
			} finally {
				workspace.close();
			}
		})();
		await runs.start(NOVEL, translate(1, spent + 1e-9));
		await until(() => runSnapshot(runs)?.state.kind === "paused");
		const state = runSnapshot(runs)?.state;
		expect(state?.kind === "paused" && state.reason.kind).toBe("budget");
		const raised = spent + 50;
		runs.control(NOVEL, thisRun(runs), { action: "budget", budgetUsd: raised });
		runs.control(NOVEL, thisRun(runs), { action: "resume" });
		const end = await nthEnd(events);
		expect(end.outcome).toBe("finished");
		const config: { budgetUsd: number | null } = JSON.parse(
			readFileSync(join(dir, "tsuzuki.json"), "utf8"),
		);
		expect(config.budgetUsd).toBe(raised);
	});

	test("a refusal naming minors ends the run paused; learn, prepass and translate then finish without that chapter", async () => {
		const { fake, engines } = slowEngines((request) =>
			request.purpose === "translate" && request.body.includes("## Chapter to translate\n\n第12章")
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request),
		);
		const { dir, runs, events } = await setup(engines);
		const paused = await runToEnd(runs, events, translate());
		expect(paused.outcome).toBe("paused");
		if (paused.outcome !== "paused") return;
		expect(paused.reason.kind === "engine" && paused.reason.error).toBe("clearance-changed");
		expect(lockStatus(dir)).toBeNull();

		const workspace = openWorkspace(dir);
		try {
			expect(isClean(workspace.store.getNotes(12))).toBe(false);
			expect(workspace.loadLearned()?.generation).not.toBe(workspace.store.clearance());
		} finally {
			workspace.close();
		}
		await expect(runs.start(NOVEL, translate())).rejects.toThrow(
			"What was learned is out of date:",
		);
		await until(() => lockStatus(dir) === null);

		expect((await runToEnd(runs, events, { command: "learn", holdout: null })).outcome).toBe(
			"finished",
		);
		expect((await runToEnd(runs, events, { command: "prepass", range: null })).outcome).toBe(
			"finished",
		);
		const sent = fake.calls.length;
		expect((await runToEnd(runs, events, translate())).outcome).toBe("finished");
		expect(translated(dir, 12)).toBe("blocked");
		expect(translated(dir, 13)).toBe("done");
		const after = fake.calls.slice(sent);
		expect(after.some((call) => call.body.includes("第12章"))).toBe(false);
	});

	test("a failed precondition rejects start and leaves no lock", async () => {
		const { root, novel, cleanup } = await makeFixtures("zh");
		cleanups.push(cleanup);
		for (const args of [
			["init", novel, "--lang", "zh", "--title", "T"],
			["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
			["align", "-C", novel],
		]) {
			expect((await tsuzuki(args)).code).toBe(0);
		}
		const runs = createRunManager({
			novelDir: (id) => novelDir(id, root),
			engines: () => slowEngines().engines,
		});
		managers.push(runs);
		await expect(runs.start(NOVEL, translate())).rejects.toThrow(
			"No glossary yet. Run `tsuzuki learn` first.",
		);
		expect(lockStatus(novel)).toBeNull();
		expect(runs.activity(NOVEL)).toBeNull();
	});

	test("U28: a start whose confirmed plan is out of date is refused, writes no run row and frees the lock", async () => {
		const { dir, runs } = await setup();
		const runCount = () => read(dir, ({ store }) => store.listRuns().length);
		const before = runCount();
		const stale = { ...translate(), confirmed: "the revision a dialog showed before a flag" };
		await expect(runs.start(NOVEL, stale)).rejects.toThrow(PLAN_CHANGED);
		expect(lockStatus(dir)).toBeNull();
		expect(runCount()).toBe(before);
		expect(runs.activity(NOVEL)).toBeNull();

		// The revision of the plan as it is now starts the run.
		const { revision } = read(dir, (workspace) =>
			planTranslate(workspace, slowEngines().engines, translate()),
		);
		await runs.start(NOVEL, { ...translate(), confirmed: revision });
		expect(runs.activity(NOVEL)).toMatchObject({ kind: "run", command: "translate" });
	});

	test("U28: the start endpoint requires the confirmed revision for translate and eval only", () => {
		const parse = (request: unknown) => runRequest.safeParse(request).success;
		expect(parse(translate())).toBe(false);
		expect(parse({ ...translate(), confirmed: "abc" })).toBe(true);
		expect(parse({ command: "eval", judge: true, run: {} })).toBe(false);
		expect(parse({ command: "eval", judge: true, run: {}, confirmed: "abc" })).toBe(true);
		expect(parse({ command: "learn", holdout: null })).toBe(true);
		expect(parse({ command: "prepass", range: null })).toBe(true);
		// Planning takes no revision: it is what makes one.
		expect(translateRequest.safeParse(translate()).success).toBe(true);
	});

	test("a task holds the lock while it runs, releases it when it throws, and refuses a start meanwhile", async () => {
		const { dir, runs, events } = await setup();
		const gate = Promise.withResolvers<void>();
		const seen: (string | undefined)[] = [];
		const task = runs.task(NOVEL, "import", async (workspace, signal) => {
			seen.push(lockStatus(workspace.paths.root)?.command);
			expect(signal.aborted).toBe(false);
			await gate.promise;
			throw new Error("the import failed");
		});
		expect(runs.activity(NOVEL)?.kind).toBe("task");
		await expect(runs.start(NOVEL, translate())).rejects.toThrow(
			"Tsuzuki is still busy with import on this novel.",
		);
		gate.resolve();
		await expect(task).rejects.toThrow("the import failed");
		await until(() => ends(events).length === 1);
		expect(seen).toEqual(["import from the web UI"]);
		expect(lockStatus(dir)).toBeNull();
		const end = ends(events)[0];
		expect(end?.outcome === "error" && end.message).toBe("the import failed");
		expect(await runs.task(NOVEL, "settings", async () => 42)).toBe(42);
		expect(ends(events)[1]?.outcome).toBe("done");
	});

	test('shutdown("drain") lets the chapter in flight finish, ends the run paused and frees the lock', async () => {
		const { dir, runs, events } = await setup();
		await runs.start(NOVEL, translate());
		await until(() => runSnapshot(runs)?.inFlight === 1);
		await runs.shutdown("drain");
		const end = ends(events)[0];
		expect(end?.outcome).toBe("paused");
		if (end?.outcome !== "paused") return;
		expect(end.reason.kind).toBe("user");
		expect(end.snapshot.aborted).toBe(0);
		expect(end.snapshot.done).toBe(1);
		expect(translated(dir, 11)).toBe("done");
		expect(lockStatus(dir)).toBeNull();
		await expect(runs.start(NOVEL, translate())).rejects.toThrow("shutting down");
	});

	// Starts a pair check whose pairing withdraws files, held at that withdrawal (before its run
	// attaches) until `release`; the novel's managed-file turn is taken first, as a writer would.
	async function heldPairCheck(dir: string, runs: RunManager) {
		const reader = openWorkspace(dir);
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const holding = withManagedFiles(reader, async () => {
			entered.resolve();
			await gate.promise;
		});
		await entered.promise;
		const override = { raw: { from: 2, to: 3 }, human: { from: 2, to: 2 } };
		const starting = runs.start(NOVEL, { command: "align", overrides: [override], reset: false });
		await Bun.sleep(20);
		// Not attached yet: still withdrawing.
		expect(runs.activity(NOVEL)).toBeNull();
		return {
			starting,
			release: async () => {
				gate.resolve();
				await holding;
				reader.close();
			},
		};
	}

	test("U76: a shutdown while a pair check withdraws, before its run attached, sends nothing", async () => {
		const { fake, engines } = slowEngines();
		const { dir, runs, events } = await setup(engines);
		const held = await heldPairCheck(dir, runs);
		const shutting = runs.shutdown("abort");
		await held.release();
		await shutting;
		await held.starting;
		expect(fake.calls).toHaveLength(0);
		expect(ends(events)[0]?.outcome).toBe("stopped");
		expect(lockStatus(dir)).toBeNull();
	});

	test("U77: a Stop for an earlier run, pressed while the next one starts, is refused and changes nothing", async () => {
		const { fake, engines } = slowEngines();
		const { dir, runs, events } = await setup(engines);
		const held = await heldPairCheck(dir, runs);
		// No page can have shown a run that has not attached, so any run id names an earlier one.
		expect(() => runs.control(NOVEL, { kind: "run", runId: 3 }, { action: "stop" })).toThrow(
			"That run is over.",
		);
		await held.release();
		await held.starting;
		const end = await nthEnd(events);
		expect(end.outcome).toBe("finished");
		expect(fake.calls.length).toBeGreaterThan(0);
		expect(lockStatus(dir)).toBeNull();
	});

	test("a folder used with the fake engine refuses a real provider", async () => {
		const { dir, runs } = await setup();
		const workspace = openWorkspace(dir, { exclusive: "test" });
		workspace.store.setMeta(FAKE_ENGINE_META_KEY, new Date().toISOString());
		workspace.close();
		const saved = process.env.TSUZUKI_ENGINE;
		delete process.env.TSUZUKI_ENGINE;
		try {
			await expect(runs.start(NOVEL, translate())).rejects.toThrow(
				"This novel folder was used with TSUZUKI_ENGINE=fake",
			);
		} finally {
			if (saved !== undefined) process.env.TSUZUKI_ENGINE = saved;
		}
		expect(lockStatus(dir)).toBeNull();
		expect(runs.activity(NOVEL)).toBeNull();
	});

	test("a job event per saved chapter, with its mark, cost and raw index", async () => {
		const { runs, events } = await setup();
		const end = await runToEnd(runs, events, translate(2));
		const jobs = events.flatMap((event) => (event.type === "job" ? [event] : []));
		expect(jobs.map((job) => job.rawIndex).sort()).toEqual([11, 12, 13]);
		for (const job of jobs) {
			expect(job.runId).toBe(end.runId ?? -1);
			expect(job.label).toBe(`ch ${job.rawIndex}`);
			expect(job.result.kind === "saved" && job.result.mark).toBe("done");
			expect(job.result.kind === "saved" && job.result.costUsd).toBeGreaterThan(0);
		}
	});

	test("snapshot events are throttled, but every change of state goes out", async () => {
		const { runs, events } = await setup(slowEngines().engines, 60_000);
		await runs.start(NOVEL, translate(2));
		expect((await nthEnd(events)).outcome).toBe("finished");
		// The controller published a snapshot per launch and per settle; only the state changes went out.
		expect(states(events)).toEqual(["running", "finished"]);
	});

	test("a new subscriber's hello carries the live run and, after it, the last end", async () => {
		const { runs, events } = await setup();
		await runs.start(NOVEL, translate());
		const live: NovelEvent[] = [];
		runs.subscribe(NOVEL, (event) => live.push(event));
		expect(live[0]?.type === "hello" && live[0].activity?.kind).toBe("run");
		const end = await nthEnd(events);
		const later: NovelEvent[] = [];
		runs.subscribe(NOVEL, (event) => later.push(event));
		expect(later[0]?.type === "hello" && later[0].last).toEqual(end);
		expect(later[0]?.type === "hello" && later[0].activity).toBeNull();
	});

	test("learn's paid finish keeps the run live: Stop aborts the held call and the run ends stopped", async () => {
		const fast = createFakeEngine({ delayMs: 5, respond: (r) => reply("zh", r) });
		// The style call, made in learn's finish, hangs until it is aborted.
		const held = createFakeEngine({ delayMs: 60_000, respond: (r) => reply("zh", r) });
		const engines: EngineProvider = () => ({
			kind: "ready",
			engine: {
				id: fast.id,
				complete: (request, signal) =>
					(request.json === STYLE_SCHEMA ? held : fast).complete(request, signal),
			},
		});
		const { runs, events } = await setup(engines);
		// A holdout other than the one prepareNovel learned with, so learn rebuilds and calls style.
		await runs.start(NOVEL, { command: "learn", holdout: 1 });
		await until(() => held.inFlight() > 0);
		expect(runSnapshot(runs)?.state.kind).toBe("running");
		runs.control(NOVEL, thisRun(runs), { action: "stop" });
		const end = await nthEnd(events);
		expect(end.outcome).toBe("stopped");
		expect(held.calls).toHaveLength(1);
		expect(held.inFlight()).toBe(0);
	});

	test("a new budget is in tsuzuki.json before control returns, lower or higher", async () => {
		const { dir, runs } = await setup();
		const onDisk = () => {
			const config: { budgetUsd: number | null } = JSON.parse(
				readFileSync(join(dir, "tsuzuki.json"), "utf8"),
			);
			return config.budgetUsd;
		};
		await runs.start(NOVEL, translate(1, 0));
		await until(() => runSnapshot(runs)?.state.kind === "paused");
		runs.control(NOVEL, thisRun(runs), { action: "budget", budgetUsd: 5 });
		expect(onDisk()).toBe(5);
		runs.control(NOVEL, thisRun(runs), { action: "budget", budgetUsd: 1 });
		expect(onDisk()).toBe(1);
		expect(runSnapshot(runs)?.budgetUsd).toBe(1);
	});

	test("a press aimed at another run or at a task is refused and changes nothing", async () => {
		const { runs, events } = await setup();
		await runs.start(NOVEL, translate());
		const runId = runIdOf(runs) ?? 0;
		const stale = { kind: "run", runId: runId - 1 } as const;
		expect(() => runs.control(NOVEL, stale, { action: "stop" })).toThrow("That run is over.");
		const task = { kind: "task", startedAt: Date.now() } as const;
		expect(() => runs.control(NOVEL, task, { action: "stop" })).toThrow("That task is over.");
		const end = await nthEnd(events);
		expect(end.outcome).toBe("finished");
	});
});

function runIdOf(runs: RunManager): number | null {
	const activity = runs.activity(NOVEL);
	return activity?.kind === "run" ? activity.runId : null;
}
