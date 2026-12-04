// The start rules the pipeline page applies, checked against real novels:
// the clearance card after a changed reimport points to the Alignment page
// before Learn, and the learn dialog's default holdout lets a new novel with
// few aligned pairs get past Learn.

import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareRun } from "../../../src/app/index.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import {
	BOOKS,
	fakeEngines,
	HUMAN,
	makeFixtures,
	prepareNovel,
	tsuzuki,
} from "../../../tests/e2e/helpers.ts";
import { clearanceSteps, startBlock } from "../shared/pipeline-rules.ts";
import { defaultHoldout, holdoutProblem } from "../shared/words-pipeline.ts";
import { pipelineView } from "./views.ts";

const { engines } = fakeEngines("zh");
let cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
});

const pipelineOf = (novel: string) => {
	const workspace = openWorkspace(novel);
	try {
		return pipelineView(workspace, engines);
	} finally {
		workspace.close();
	}
};

test("after a changed reimport the clearance card sends the owner to Alignment before Learn", async () => {
	const { root, novel, cleanup } = await prepareNovel("zh", engines);
	cleanups.push(cleanup);
	expect((await tsuzuki(["translate", "-C", novel, "--limit", "1"], engines)).code).toBe(0);
	// A raw chapter inside the pairs changes, which clears the alignment.
	const changed = [BOOKS.zh.title(3), "改写的一段。", ...BOOKS.zh.raw(3)].join("\n\n");
	writeFileSync(join(root, "raw", "3.txt"), changed);
	expect((await tsuzuki(["import", "-C", novel, "--raw", join(root, "raw")], engines)).code).toBe(
		0,
	);

	const pipeline = pipelineOf(novel);
	expect(pipeline.clearance).not.toBeNull();
	expect(pipeline.next).toBe("align");
	expect(startBlock(pipeline, "learn")).toEqual({ missing: "align" });
	const [learn, prepass, translate] = clearanceSteps(pipeline);
	expect(learn).toEqual({ kind: "blocked", block: { missing: "align" } });
	expect(prepass).toEqual({ kind: "waiting" });
	expect(translate).toEqual({ kind: "waiting" });

	// Once the pairing is redone, Learn is the step to start.
	expect((await tsuzuki(["align", "-C", novel], engines)).code).toBe(0);
	expect(clearanceSteps(pipelineOf(novel))[0]).toEqual({ kind: "ready" });
});

test("the learn dialog's default holdout leaves a pair to learn from, and learn accepts it", async () => {
	const { root, novel, cleanup } = await makeFixtures("zh");
	cleanups.push(cleanup);
	// Only 3 fan-translated chapters: 3 aligned pairs, fewer than the default holdout of 8.
	for (let n = 4; n <= HUMAN; n++) rmSync(join(root, "human", `${n}.txt`));
	const steps = [
		["init", novel, "--lang", "zh", "--title", "Few pairs"],
		["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
		["align", "-C", novel],
	];
	for (const args of steps) expect((await tsuzuki(args, engines)).code).toBe(0);

	const pairs = pipelineOf(novel).numbers.align.pairs;
	expect(pairs).toBe(3);
	const workspace = openWorkspace(novel, { exclusive: "test" });
	try {
		const configured = workspace.config.holdout;
		expect(configured).toBeGreaterThanOrEqual(pairs);
		// What the dialog submitted before: the configured holdout, which learn refuses.
		expect(holdoutProblem(configured, pairs)).not.toBeNull();
		const prepared = prepareRun(workspace, engines, { command: "learn", holdout: null });
		await expect(prepared.run({ endOnPause: () => true, warn: () => {} })).rejects.toThrow(
			/leaves nothing to learn from/,
		);

		const holdout = defaultHoldout(configured, pairs);
		expect(holdout).toBe(2);
		expect(holdoutProblem(holdout, pairs)).toBeNull();
		expect(holdoutProblem(pairs, pairs)).not.toBeNull();
		const learn = prepareRun(workspace, engines, { command: "learn", holdout });
		const { outcome } = await learn.run({ endOnPause: () => true, warn: () => {} });
		expect(outcome.kind).toBe("finished");
		expect(workspace.config.holdout).toBe(2);
	} finally {
		workspace.close();
	}
});
