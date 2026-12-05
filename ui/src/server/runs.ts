// The run manager (DESIGN section 5): starts, steers and watches the runs and
// tasks of every novel from the server process. At most one activity per
// novel, holding that novel's tsuzuki.lock. Runs go through `prepareRun`, so
// the clearance gate, budget guard and fake-folder guard apply as on the CLI.

import {
	FinishFailed,
	type PreparedRun,
	prepareRun,
	type RunMeter,
	type RunRequest,
	type StepOutcome,
} from "../../../src/app/index.ts";
import type { RunController, RunSnapshot } from "../../../src/core/run.ts";
import type { Workspace } from "../../../src/core/store.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import type { Activity, NovelEvent, RunEnd, TaskCommand } from "../shared/events.ts";
import { novelDir } from "./library.ts";
import { runtime } from "./runtime.ts";

/** A run-panel button: the CLI's keys as requests. */
export type Control =
	| { action: "pause" }
	| { action: "resume" }
	| { action: "stop" }
	| { action: "budget"; budgetUsd: number | null }
	| { action: "concurrency"; concurrency: number };

/**
 * The activity a button belongs to, as the panel showed it: a run by its id,
 * a task by when it started (a later task on the novel starts later).
 */
export type ControlTarget = { kind: "run"; runId: number } | { kind: "task"; startedAt: number };

/** The one place the UI starts, steers and watches work on a novel. */
export type RunManager = {
	/** What is happening in this novel right now, or null. */
	activity(novel: string): Activity | null;
	/**
	 * Resolves once the run is recorded and dispatching. Rejects with a plain
	 * sentence otherwise, with the lock released. A refusal before the step
	 * is built records no run; among them `PlanChanged` when the request's
	 * `confirmed` revision is not the plan `prepareRun` makes under the lock.
	 * A step whose build throws leaves its run recorded with outcome `error`.
	 */
	start(novel: string, request: RunRequest): Promise<void>;
	/**
	 * Applies a button press to the novel's run (only `stop` to a task) when
	 * `target` is what is going now. A new budget is saved to tsuzuki.json
	 * before this returns. Throws a plain sentence when nothing can take it.
	 */
	control(novel: string, target: ControlTarget, control: Control): void;
	/** A locked operation without a controller: import, align, export choice, settings, glossary. */
	task<T>(
		novel: string,
		command: TaskCommand,
		fn: (workspace: Workspace, signal: AbortSignal) => Promise<T>,
	): Promise<T>;
	/** Delivers `hello` at once, then every event for the novel. Returns unsubscribe. */
	subscribe(novel: string, listener: (event: NovelEvent) => void): () => void;
	/** "drain" pauses every run and resolves when nothing is in flight; "abort" stops them. */
	shutdown(mode: "drain" | "abort"): Promise<void>;
};

/** What the manager needs from the process: where a novel lives and which engines exist. */
export type RunManagerDeps = {
	/** The folder of a novel id; throws a plain sentence for a bad one. */
	novelDir: (novel: string) => string;
	/** Called per start, so a login done while the server is up is picked up. */
	engines: () => EngineProvider;
	/** Sent in every `hello`; a new one tells the client the server restarted. */
	serverId?: string;
	/** Least time between two snapshot events of one run, unless the state changes. */
	snapshotMs?: number;
};

// A run is live once `attach` handed over its controller.
type LiveRun = {
	runId: number;
	controller: RunController;
	meter: () => RunMeter;
	snapshot: RunSnapshot;
};
type Slot =
	| {
			kind: "run";
			command: PreparedRun["command"];
			choice: PreparedRun["choice"];
			live: LiveRun | null;
			/** Stop was pressed before the run attached; `attach` stops its controller first (U76). */
			stopped: boolean;
			settled: Promise<void>;
	  }
	| {
			kind: "task";
			command: TaskCommand;
			startedAt: number;
			abort: AbortController;
			settled: Promise<void>;
	  };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Prepass and translate jobs are named `raw:<index>`; learn's jobs are pairs of ranges.
const rawIndexOf = (jobId: string) => {
	const match = /^raw:(\d+)$/.exec(jobId);
	return match ? Number(match[1]) : null;
};

const article = (word: string) => (/^[aeiou]/.test(word) ? "An" : "A");

function closeQuietly(workspace: Workspace): void {
	try {
		workspace.close();
	} catch {
		// The lock is released in close's own finally; a failing database close changes nothing here.
	}
}

// Sends at most one snapshot per `ms`, but a change of state kind at once. The
// latest numbers go out at the end of each window, so nothing is left stale.
function throttle(send: () => void, ms: number) {
	let lastKind: string | null = null;
	let lastAt = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const cancel = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	};
	const flush = () => {
		cancel();
		lastAt = Date.now();
		send();
	};
	return {
		push(kind: string) {
			if (kind !== lastKind || Date.now() - lastAt >= ms) {
				lastKind = kind;
				flush();
			} else {
				timer ??= setTimeout(flush, ms - (Date.now() - lastAt));
			}
		},
		cancel,
	};
}

// The end of a run that settled with an outcome.
function endOf(command: string, outcome: StepOutcome, lines: string[]): RunEnd {
	const { runId, snapshot, failures } = outcome;
	const at = Date.now();
	return outcome.kind === "paused"
		? { command, runId, at, outcome: "paused", reason: outcome.reason, snapshot, failures, lines }
		: { command, runId, at, outcome: outcome.kind, snapshot, failures, lines };
}

/**
 * Builds a run manager. Each run or task opens its novel with the lock named
 * "<command> from the web UI", so a CLI command on that novel is refused
 * with a sentence naming the web UI, and a CLI command already running makes
 * `start` and `task` reject with the store's "Another tsuzuki command" sentence.
 */
export function createRunManager(deps: RunManagerDeps): RunManager {
	const serverId = deps.serverId ?? crypto.randomUUID();
	const snapshotMs = deps.snapshotMs ?? 250;
	const slots = new Map<string, Slot>();
	const lasts = new Map<string, RunEnd>();
	const listeners = new Map<string, Set<(event: NovelEvent) => void>>();
	let closing: "drain" | "abort" | null = null;

	const emit = (novel: string, event: NovelEvent) => {
		for (const listener of listeners.get(novel) ?? []) {
			try {
				listener(event);
			} catch {
				// A closed stream must not break a run.
			}
		}
	};

	const activity = (novel: string): Activity | null => {
		const slot = slots.get(novel);
		if (!slot) return null;
		if (slot.kind === "task") {
			return { kind: "task", command: slot.command, startedAt: slot.startedAt };
		}
		const { live } = slot;
		if (!live) return null;
		return {
			kind: "run",
			runId: live.runId,
			command: slot.command,
			choice: slot.choice,
			snapshot: live.snapshot,
			...live.meter(),
		};
	};

	// Throws when the novel is busy in this process or the server is shutting down.
	const refuseNew = (novel: string) => {
		if (closing) throw new Error("Tsuzuki is shutting down. Start it again to continue.");
		const slot = slots.get(novel);
		if (slot?.kind === "run") {
			throw new Error(
				`${article(slot.command)} ${slot.command} run is already going for this novel.`,
			);
		}
		if (slot?.kind === "task") {
			throw new Error(
				`Tsuzuki is still busy with ${slot.command} on this novel. Try again when it is done.`,
			);
		}
	};

	async function start(novel: string, request: RunRequest): Promise<void> {
		refuseNew(novel);
		const workspace = openWorkspace(deps.novelDir(novel), {
			exclusive: `${request.command} from the web UI`,
		});
		let prepared: PreparedRun;
		try {
			prepared = prepareRun(workspace, deps.engines(), request);
		} catch (error) {
			workspace.close();
			throw error;
		}
		const { command } = prepared;
		const settled = Promise.withResolvers<void>();
		const slot: Extract<Slot, { kind: "run" }> = {
			kind: "run",
			command,
			choice: prepared.choice,
			live: null,
			stopped: false,
			settled: settled.promise,
		};
		slots.set(novel, slot);
		const attached = Promise.withResolvers<void>();
		const snapshots = throttle(() => {
			const current = activity(novel);
			if (current) emit(novel, { type: "snapshot", activity: current });
		}, snapshotMs);

		const report = prepared.run({
			// A pause stays in the process for the owner to resume, except while shutting down.
			endOnPause: () => closing !== null,
			// Called before the controller starts. A shutdown or a Stop that came while the run was
			// still starting (align's withdrawal, U76) stops it here, so its first dispatch is refused
			// and nothing is sent.
			attach(controller, run) {
				if (closing !== null || slot.stopped) controller.stop();
				const live: LiveRun = { ...run, controller, snapshot: controller.snapshot() };
				slot.live = live;
				const unsubscribe = controller.subscribe((snapshot) => {
					live.snapshot = snapshot;
					snapshots.push(snapshot.state.kind);
				});
				attached.resolve();
				return () => {
					unsubscribe();
					snapshots.cancel();
				};
			},
			onJob(job, result) {
				if (!slot.live) return;
				const { runId } = slot.live;
				emit(novel, { type: "job", runId, label: job.label, rawIndex: rawIndexOf(job.id), result });
			},
			warn: (text) => emit(novel, { type: "notice", level: "warn", text }),
		});

		// Settles the run: an error before `attach` rejects `start`; anything later becomes the end event.
		const finished = (async () => {
			let end: RunEnd | null = null;
			try {
				const { outcome, lines } = await report;
				end = endOf(command, outcome, lines);
			} catch (error) {
				if (!slot.live) throw error;
				const failures = error instanceof FinishFailed ? error.failures : [];
				const { runId } = slot.live;
				end = {
					command,
					runId,
					at: Date.now(),
					outcome: "error",
					message: messageOf(error),
					failures,
				};
			} finally {
				snapshots.cancel();
				closeQuietly(workspace);
				slots.delete(novel);
				settled.resolve();
				if (end) {
					lasts.set(novel, end);
					emit(novel, { type: "end", end });
				}
			}
		})();
		await Promise.race([attached.promise, finished]);
	}

	function control(novel: string, target: ControlTarget, control: Control): void {
		const slot = slots.get(novel);
		if (!slot) throw new Error("Nothing is running for this novel.");
		// A stale page must not steer a newer run or task.
		const current =
			slot.kind === "task"
				? target.kind === "task" && target.startedAt === slot.startedAt
				: target.kind === "run" && (slot.live === null || target.runId === slot.live.runId);
		if (!current) {
			const what = target.kind === "run" ? "run" : "task";
			throw new Error(`That ${what} is over. The panel now shows what is going on in this novel.`);
		}
		if (slot.kind === "task") {
			if (control.action !== "stop") {
				throw new Error(`Only Stop works while ${slot.command} is going.`);
			}
			slot.abort.abort();
			return;
		}
		if (!slot.live) {
			// Carried to the controller when it attaches, before any call (U76).
			if (control.action === "stop") {
				slot.stopped = true;
				return;
			}
			throw new Error("The run is still starting. Try again in a moment.");
		}
		const { controller } = slot.live;
		// Saved to tsuzuki.json (driveStep's setBudget) before the press is acknowledged, so a
		// crash keeps it; the snapshot it publishes carries the new budget to every page.
		if (control.action === "budget") {
			controller.setBudget(control.budgetUsd);
			return;
		}
		// Applied after the caller returns, never inside the controller's own update.
		queueMicrotask(() => {
			switch (control.action) {
				case "pause":
					return controller.pause();
				case "resume":
					return controller.resume();
				case "stop":
					return controller.stop();
				case "concurrency":
					return controller.setConcurrency(control.concurrency);
			}
		});
	}

	async function task<T>(
		novel: string,
		command: TaskCommand,
		fn: (workspace: Workspace, signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		refuseNew(novel);
		const workspace = openWorkspace(deps.novelDir(novel), {
			exclusive: `${command} from the web UI`,
		});
		const settled = Promise.withResolvers<void>();
		const startedAt = Date.now();
		const abort = new AbortController();
		slots.set(novel, { kind: "task", command, startedAt, abort, settled: settled.promise });
		emit(novel, { type: "snapshot", activity: { kind: "task", command, startedAt } });
		let failure: string | null = null;
		try {
			return await fn(workspace, abort.signal);
		} catch (error) {
			failure = messageOf(error);
			throw error;
		} finally {
			closeQuietly(workspace);
			slots.delete(novel);
			settled.resolve();
			const base = { command, runId: null, at: Date.now() };
			const end: RunEnd =
				failure === null
					? { ...base, outcome: "done" }
					: { ...base, outcome: "error", message: failure, failures: [] };
			emit(novel, { type: "end", end });
		}
	}

	function subscribe(novel: string, listener: (event: NovelEvent) => void): () => void {
		listener({
			type: "hello",
			serverId,
			activity: activity(novel),
			last: lasts.get(novel) ?? null,
		});
		const set = listeners.get(novel) ?? new Set();
		set.add(listener);
		listeners.set(novel, set);
		return () => {
			set.delete(listener);
			if (set.size === 0 && listeners.get(novel) === set) listeners.delete(novel);
		};
	}

	async function shutdown(mode: "drain" | "abort"): Promise<void> {
		closing = mode === "abort" || closing === "abort" ? "abort" : "drain";
		for (const slot of slots.values()) {
			if (slot.kind === "task") {
				if (closing === "abort") slot.abort.abort();
				continue;
			}
			// A run still starting is stopped by `attach`, which reads `closing` (U76).
			const controller = slot.live?.controller;
			if (!controller) continue;
			const state = controller.snapshot().state.kind;
			// A running run drains and then ends paused (endOnPause now says so). One already
			// paused has nothing in flight, so stopping it loses nothing.
			if (closing === "abort" || state === "paused") controller.stop();
			else if (state === "running") controller.pause();
		}
		await Promise.all([...slots.values()].map((slot) => slot.settled));
	}

	return { activity, start, control, task, subscribe, shutdown };
}

declare global {
	var tsuzukiRunManager: RunManager | undefined;
}

// First Ctrl-C (or SIGTERM): let the chapters in flight finish, then exit.
// Second: stop at once. The same meaning as on the CLI.
function exitOnSignals(runs: RunManager): void {
	let received = 0;
	const onSignal = () => {
		received += 1;
		const mode = received === 1 ? "drain" : "abort";
		if (mode === "drain") {
			process.stderr.write(
				"Finishing the chapters in flight, then quitting. Press Ctrl-C again to stop at once.\n",
			);
		}
		void runs.shutdown(mode).finally(() => process.exit(mode === "drain" ? 0 : 130));
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
}

/**
 * The run manager of this server process, built from `runtime()` on first use
 * and kept on globalThis, so a dev reload does not orphan a live run (DESIGN
 * trap 5). Creating it installs the Ctrl-C handlers.
 */
export function manager(): RunManager {
	if (globalThis.tsuzukiRunManager) return globalThis.tsuzukiRunManager;
	const created = createRunManager({
		novelDir: (novel) => novelDir(novel),
		engines: () => runtime().engines(),
		serverId: runtime().serverId,
	});
	globalThis.tsuzukiRunManager = created;
	exitOnSignals(created);
	return created;
}
