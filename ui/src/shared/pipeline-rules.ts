// What a start needs before it can run (DESIGN section 9, "Pipeline"). The
// pipeline list and the clearance card both read these, so they enable the
// same buttons for the same reasons. Types only from the server, so this file
// is safe in the browser.

import type { Pipeline, PipelineStepId, StartCommand } from "./words-pipeline.ts";

/** The steps a start needs done first. Eval never blocks translate. */
export const REQUIRES: Record<StartCommand, PipelineStepId[]> = {
	learn: ["import", "align"],
	prepass: ["align", "learn"],
	eval: ["learn"],
	translate: ["learn"],
};

/**
 * Why `command` cannot start, from the pipeline alone: the first earlier step
 * that is not done, or its provider's problem. Null when it can start; the
 * novel being busy is the caller's to add.
 */
export function startBlock(
	pipeline: Pipeline,
	command: StartCommand,
): { missing: PipelineStepId } | { engineProblem: string } | null {
	const stateOf = (id: PipelineStepId) => pipeline.steps.find((step) => step.id === id)?.state;
	const missing = REQUIRES[command].find((id) => stateOf(id) !== "done");
	if (missing) return { missing };
	const engineProblem = pipeline.steps.find((step) => step.id === command)?.engineProblem ?? null;
	return engineProblem ? { engineProblem } : null;
}

/**
 * One step of the clearance card: done, ready to start, waiting for the card's
 * step before it, or held back by `startBlock` (an earlier pipeline step to redo,
 * such as the pairing after a changed reimport, or a provider problem).
 */
export type ClearanceStepState =
	| { kind: "done" }
	| { kind: "ready" }
	| { kind: "waiting" }
	| { kind: "blocked"; block: NonNullable<ReturnType<typeof startBlock>> };

/** The state of each of the clearance card's steps (learn, prepass, translate), in order. */
export function clearanceSteps(pipeline: Pipeline): ClearanceStepState[] {
	const stateOf = (id: PipelineStepId) => pipeline.steps.find((step) => step.id === id)?.state;
	const commands = ["learn", "prepass", "translate"] as const;
	const done = [stateOf("learn") === "done", stateOf("prepass") === "done", false];
	return commands.map((command, i): ClearanceStepState => {
		if (done[i]) return { kind: "done" };
		if (!done.slice(0, i).every(Boolean)) return { kind: "waiting" };
		const block = startBlock(pipeline, command);
		return block ? { kind: "blocked", block } : { kind: "ready" };
	});
}
