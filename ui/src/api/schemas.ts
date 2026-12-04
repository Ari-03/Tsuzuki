// Zod schemas for what the browser sends to start, plan and steer runs. Each is
// checked against the type the server code takes, so a change there fails to
// compile here. They check shape only; the meaning (a model in the price table,
// a range inside the book) is checked by `src/app`, with its own sentences.

import { z } from "zod";
import type {
	AlignOverride,
	AlignRequest,
	RunOverrides,
	RunRequest,
	TranslateRequest,
} from "../../../src/app/index.ts";
import type { Control } from "../server/runs.ts";

/** A novel's folder name. The run manager resolves it inside the library and refuses anything else. */
export const novelName = z.string().min(1).max(255);

const range = z.object({ from: z.number().int().min(1), to: z.number().int().min(1) });

const orderedRange = range.refine((r) => r.from <= r.to, "A range must start before it ends.");

/** One pair fixed by hand on the alignment page. */
export const alignOverride = z.object({
	raw: orderedRange,
	human: orderedRange,
}) satisfies z.ZodType<AlignOverride>;

const overrides = z.object({
	engine: z.string().optional(),
	model: z.string().optional(),
	effort: z.string().optional(),
	budgetUsd: z.number().nonnegative().optional(),
	concurrency: z.number().int().min(1).max(64).optional(),
}) satisfies z.ZodType<RunOverrides>;

const translate = z.object({
	command: z.literal("translate"),
	range: range.nullable(),
	limit: z.number().int().min(1).nullable(),
	retryFlagged: z.boolean(),
	retryRefused: z.boolean(),
	onlyFlagged: z.boolean().optional(),
	run: overrides,
});

const evalRun = z.object({ command: z.literal("eval"), judge: z.boolean(), run: overrides });

/** A translate or eval request: what `planRun` can plan. */
export const translateRequest = z.discriminatedUnion("command", [
	translate,
	evalRun,
]) satisfies z.ZodType<TranslateRequest>;

/** The paid check of weak pairs, as `planAlignRun` plans it; the alignment page sends no fixes. */
export const alignRequest = z.object({
	command: z.literal("align"),
	overrides: z.array(alignOverride).max(1000),
	reset: z.boolean(),
}) satisfies z.ZodType<AlignRequest>;

// The plan's `revision` the start dialog showed. `prepareRun` plans again under
// the novel's lock and refuses the start (`PlanChanged`) when it differs (U28).
const confirmed = { confirmed: z.string().min(1) };

/**
 * Any run the manager can start: the pair check, learn, prepass, translate or
 * eval. A paid pair check, translate or eval start carries the revision the
 * owner confirmed.
 */
export const runRequest = z.discriminatedUnion("command", [
	alignRequest.extend(confirmed),
	z.object({ command: z.literal("learn"), holdout: z.number().int().min(0).nullable() }),
	z.object({ command: z.literal("prepass"), range: range.nullable() }),
	translate.extend(confirmed),
	evalRun.extend(confirmed),
]) satisfies z.ZodType<RunRequest>;

/** A run-panel button. */
export const control = z.discriminatedUnion("action", [
	z.object({ action: z.enum(["pause", "resume", "stop"]) }),
	z.object({ action: z.literal("budget"), budgetUsd: z.number().nonnegative().nullable() }),
	z.object({ action: z.literal("concurrency"), concurrency: z.number().int().min(1).max(64) }),
]) satisfies z.ZodType<Control>;
