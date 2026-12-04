// What the server tells the browser about a novel, over its event stream
// (DESIGN section 6). The run manager builds these events, the SSE route
// frames them, and the client reads them back through `decodeEvent`.

import { z } from "zod";
import type { JobFailure, JobOutcome, RunRequest } from "../../../src/app/index.ts";
import type { PauseReason, RunSnapshot, RunState } from "../../../src/core/run.ts";
import type { Effort, EngineId, ModelChoice } from "../../../src/core/types.ts";
import type { EngineErrorKind } from "../../../src/engines/engine.ts";

/**
 * The model a run uses, as the browser sees it. The model is plain text: checking
 * it against the price table would ship that table (and every provider's name)
 * to the browser, and the page only shows it.
 */
export type RunChoice = Omit<ModelChoice, "model"> & { model: string };

/** The short locked operations that run without a controller (`RunManager.task`). */
export const TASK_COMMANDS = ["import", "align", "export", "settings", "glossary"] as const;

/** A short locked operation: import, align, export choice, settings or a glossary edit. */
export type TaskCommand = (typeof TASK_COMMANDS)[number];

/** What is happening in a novel right now: a run with its controller, or a task. */
export type Activity =
	| {
			kind: "run";
			runId: number;
			command: RunRequest["command"];
			choice: RunChoice;
			snapshot: RunSnapshot;
			/** Share of prompt tokens read from the cache in this run; null before the first call. */
			cacheShare: number | null;
			/** True when part of the spend is an estimate: the UI shows `~` before amounts. */
			hasEstimate: boolean;
	  }
	| { kind: "task"; command: TaskCommand; startedAt: number };

/**
 * How a run or task ended. A clearance pause is `outcome: "paused"` with
 * `reason.error === "clearance-changed"`. `failures` on an error lists the
 * jobs that had failed when `finish` threw (empty for a task).
 */
export type RunEnd = { command: string; runId: number | null; at: number } & (
	| {
			outcome: "finished" | "stopped";
			snapshot: RunSnapshot;
			failures: JobFailure[];
			lines: string[];
	  }
	| {
			outcome: "paused";
			reason: PauseReason;
			snapshot: RunSnapshot;
			failures: JobFailure[];
			lines: string[];
	  }
	| { outcome: "done" }
	| { outcome: "error"; message: string; failures: JobFailure[] }
);

/** One message on a novel's event stream. `hello` is always first and carries the whole state. */
export type NovelEvent =
	| { type: "hello"; serverId: string; activity: Activity | null; last: RunEnd | null }
	| { type: "snapshot"; activity: Activity }
	| { type: "job"; runId: number; label: string; rawIndex: number | null; result: JobOutcome }
	| { type: "notice"; level: "info" | "warn"; text: string }
	| { type: "end"; end: RunEnd };

// A string union as a schema. The record must name every member, so a member
// added to the union fails to compile here instead of failing to decode.
const oneOf = <T extends string>(members: Record<T, true>) =>
	z.custom<T>((value) => typeof value === "string" && Object.hasOwn(members, value));

const runChoice: z.ZodType<RunChoice> = z.object({
	engine: oneOf<EngineId>({ "claude-api": true, "openai-api": true, "claude-plan": true }),
	model: z.string(),
	effort: oneOf<Effort>({ low: true, medium: true, high: true, xhigh: true, max: true }),
	thinking: z.enum(["adaptive", "off"]),
});

const errorKind = oneOf<EngineErrorKind>({
	"credit-exhausted": true,
	"spend-limit": true,
	auth: true,
	"rate-limited": true,
	overloaded: true,
	aborted: true,
	"invalid-request": true,
	transient: true,
	"clearance-changed": true,
});

const pauseReason: z.ZodType<PauseReason> = z.union([
	z.object({ kind: z.literal("user") }),
	z.object({ kind: z.literal("budget"), spentUsd: z.number(), budgetUsd: z.number() }),
	z.object({ kind: z.literal("engine"), error: errorKind, message: z.string() }),
	z.object({ kind: z.literal("failures"), consecutive: z.number(), lastMessage: z.string() }),
]);

const runState: z.ZodType<RunState> = z.union([
	z.object({ kind: z.enum(["idle", "running", "stopping", "stopped", "finished"]) }),
	z.object({ kind: z.enum(["draining", "paused"]), reason: pauseReason }),
]);

const runSnapshot: z.ZodType<RunSnapshot> = z.object({
	state: runState,
	total: z.number(),
	pending: z.number(),
	inFlight: z.number(),
	done: z.number(),
	flagged: z.number(),
	refused: z.number(),
	blocked: z.number(),
	failed: z.number(),
	aborted: z.number(),
	spentUsd: z.number(),
	runSpentUsd: z.number(),
	budgetUsd: z.number().nullable(),
	avgCostUsd: z.number().nullable(),
	projectedUsd: z.number(),
	concurrency: z.number(),
	startedAt: z.number(),
	finishing: z.boolean(),
});

const activity: z.ZodType<Activity> = z.union([
	z.object({
		kind: z.literal("run"),
		runId: z.number(),
		command: oneOf<RunRequest["command"]>({
			align: true,
			learn: true,
			prepass: true,
			translate: true,
			eval: true,
		}),
		choice: runChoice,
		snapshot: runSnapshot,
		cacheShare: z.number().nullable(),
		hasEstimate: z.boolean(),
	}),
	z.object({ kind: z.literal("task"), command: z.enum(TASK_COMMANDS), startedAt: z.number() }),
]);

const failure = z.object({ label: z.string(), message: z.string() });
const ended = { command: z.string(), runId: z.number().nullable(), at: z.number() };

const runEnd: z.ZodType<RunEnd> = z.union([
	z.object({
		...ended,
		outcome: z.enum(["finished", "stopped"]),
		snapshot: runSnapshot,
		failures: z.array(failure),
		lines: z.array(z.string()),
	}),
	z.object({
		...ended,
		outcome: z.literal("paused"),
		reason: pauseReason,
		snapshot: runSnapshot,
		failures: z.array(failure),
		lines: z.array(z.string()),
	}),
	z.object({ ...ended, outcome: z.literal("done") }),
	z.object({
		...ended,
		outcome: z.literal("error"),
		message: z.string(),
		failures: z.array(failure),
	}),
]);

const jobOutcome: z.ZodType<JobOutcome> = z.union([
	z.object({
		kind: z.literal("saved"),
		mark: z.enum(["done", "flagged", "refused", "blocked"]),
		costUsd: z.number(),
		costIsEstimate: z.boolean(),
	}),
	z.object({ kind: z.literal("failed"), message: z.string() }),
]);

const novelEvent: z.ZodType<NovelEvent> = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("hello"),
		serverId: z.string(),
		activity: activity.nullable(),
		last: runEnd.nullable(),
	}),
	z.object({ type: z.literal("snapshot"), activity }),
	z.object({
		type: z.literal("job"),
		runId: z.number(),
		label: z.string(),
		rawIndex: z.number().nullable(),
		result: jobOutcome,
	}),
	z.object({ type: z.literal("notice"), level: z.enum(["info", "warn"]), text: z.string() }),
	z.object({ type: z.literal("end"), end: runEnd }),
]);

/**
 * Reads one SSE message back into an event: `type` is the `event:` field and
 * `data` the `data:` text. Null for anything that is not a well-formed event
 * of that type, so a client never trusts an unchecked shape.
 */
export function decodeEvent(type: string, data: string): NovelEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return null;
	}
	const parsed = novelEvent.safeParse(value);
	return parsed.success && parsed.data.type === type ? parsed.data : null;
}
