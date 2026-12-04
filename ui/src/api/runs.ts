// Server functions for runs: start one, press a run-panel button, or plan a
// translate, eval, pair check or learn run. Starting and steering go through
// the run manager; planning only reads.

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { planAlign, planLearn, planTranslate } from "../../../src/app/index.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { novelDir } from "../server/library.ts";
import { type ControlTarget, manager } from "../server/runs.ts";
import { runtime } from "../server/runtime.ts";
import { alignRequest, control, novelName, runRequest, translateRequest } from "./schemas.ts";

/**
 * Starts a run. A pair check, translate or eval start carries `confirmed`, the
 * plan revision the dialog showed; the run manager's `prepareRun` plans again under
 * the novel's lock and rejects with `PlanChanged`'s sentence when what the run
 * would send or cost has changed since. Resolves with the live activity, or
 * rejects with the sentence that says why not.
 */
export const startRun = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, request: runRequest }))
	.handler(async ({ data }) => {
		const runs = manager();
		await runs.start(data.novel, data.request);
		return runs.activity(data.novel);
	});

/** The run or task the pressed panel showed. */
const controlTarget = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("run"), runId: z.number().int() }),
	z.object({ kind: z.literal("task"), startedAt: z.number() }),
]) satisfies z.ZodType<ControlTarget>;

/**
 * Pause, resume, stop, a new budget or a new number of chapters at once for
 * the novel's run, refused unless `target` is the run or task going now.
 */
export const controlRun = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, target: controlTarget, control }))
	.handler(({ data }) => {
		manager().control(data.novel, data.target, data.control);
		return null;
	});

/**
 * What a translate or eval run would send and cost, the CLI's `--dry-run`.
 * Takes no lock, writes nothing and calls no engine. The plan reads the
 * learned files before its store snapshot itself (U55).
 */
export const planRun = createServerFn({ method: "GET" })
	.validator(z.object({ novel: novelName, request: translateRequest }))
	.handler(({ data }) => {
		const workspace = openWorkspace(novelDir(data.novel));
		try {
			return planTranslate(workspace, runtime().engines(), data.request);
		} finally {
			workspace.close();
		}
	});

/**
 * What the pair check would cost, on which model, under which budget
 * (`planAlign`). The alignment page starts it with this plan's revision.
 * Takes no lock, writes nothing and calls no engine.
 */
export const planAlignRun = createServerFn({ method: "GET" })
	.validator(z.object({ novel: novelName, request: alignRequest }))
	.handler(({ data }) => {
		const workspace = openWorkspace(novelDir(data.novel));
		try {
			return planAlign(workspace, data.request);
		} finally {
			workspace.close();
		}
	});

/**
 * What a learn run with `holdout` (null: the novel's) would call on each
 * model and cost, and what a changed holdout sets aside (`planLearn`). Takes
 * no lock, writes nothing and calls no engine.
 */
export const planLearnRun = createServerFn({ method: "GET" })
	.validator(z.object({ novel: novelName, holdout: z.number().int().min(0).nullable() }))
	.handler(({ data }) => {
		const workspace = openWorkspace(novelDir(data.novel));
		try {
			return planLearn(workspace, data.holdout);
		} finally {
			workspace.close();
		}
	});
