// Server functions for runs: start one, press a run-panel button, or plan a
// translate or eval run. Starting and steering go through the run manager;
// planning only reads.

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { planTranslate } from "../../../src/app/index.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { novelDir } from "../server/library.ts";
import { manager } from "../server/runs.ts";
import { runtime } from "../server/runtime.ts";
import { control, novelName, runRequest, translateRequest } from "./schemas.ts";

/** Starts a run. Resolves with the live activity, or rejects with the sentence that says why not. */
export const startRun = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, request: runRequest }))
	.handler(async ({ data }) => {
		const runs = manager();
		await runs.start(data.novel, data.request);
		return runs.activity(data.novel);
	});

/** Pause, resume, stop, a new budget or a new number of chapters at once for the novel's run. */
export const controlRun = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, control }))
	.handler(({ data }) => {
		manager().control(data.novel, data.control);
		return null;
	});

/**
 * What a translate or eval run would send and cost, the CLI's `--dry-run`.
 * Takes no lock, writes nothing and calls no engine.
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
