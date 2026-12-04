import { describe, expect, test } from "bun:test";
import type { RunSnapshot } from "../../../src/core/run.ts";
import type { RunEnd } from "./events.ts";
import {
	allDoneAttentionText,
	attentionText,
	budgetLine,
	busyText,
	holdoutChangeText,
	type LastRun,
	type LearnPlan,
	lastRunText,
	learnModelText,
	learnTotalText,
	needsPrepassText,
	pageWords,
	planChangedText,
	planText,
	rangeProblem,
	restampLines,
	STEPS,
	setAsideText,
	startLabel,
	startProblemText,
	waitingText,
} from "./words-pipeline.ts";

const run = (outcome: string | null, extra: Partial<LastRun> = {}): LastRun => ({
	id: 14,
	command: "translate",
	startedAt: "2026-12-04T09:10:00",
	endedAt: "2026-12-04T09:41:00",
	outcome,
	didNotFinish: false,
	...extra,
});

const snapshot = (aborted: number): RunSnapshot => ({
	state: { kind: "stopped" },
	total: 20,
	pending: 15,
	done: 5,
	flagged: 0,
	refused: 0,
	blocked: 0,
	failed: 0,
	aborted,
	inFlight: 0,
	spentUsd: 0.2,
	runSpentUsd: 0.2,
	budgetUsd: null,
	avgCostUsd: 0.04,
	projectedUsd: 0.8,
	concurrency: 2,
	startedAt: 0,
	finishing: false,
});

describe("words for the pipeline page", () => {
	test("no sentence names a terminal command", () => {
		const all = [
			...Object.values(STEPS).flatMap((s) => [s.name, s.about]),
			waitingText("learn"),
			busyText(null, true),
			lastRunText(run(null, { outcome: null, didNotFinish: true })).warn,
		].join(" ");
		expect(all).not.toMatch(/tsuzuki [a-z]/);
	});

	test("a waiting step names the step it waits for", () => {
		expect(waitingText("align")).toBe("Available once Align is done.");
	});

	test("busy: a run, a task, another program, or free", () => {
		expect(busyText(null, false)).toBeNull();
		expect(busyText(null, true)).toBe(
			"Another program is using this novel. Wait until it is done.",
		);
		expect(busyText({ kind: "task", command: "import", startedAt: 0 }, false)).toBe(
			"Wait a moment: importing the files.",
		);
		expect(
			busyText(
				{
					kind: "run",
					runId: 1,
					command: "prepass",
					choice: { engine: "claude-api", model: "m", effort: "low", thinking: "off" },
					snapshot: snapshot(0),
					cacheShare: null,
					hasEstimate: false,
				},
				true,
			),
		).toBe("Wait until the prepass run ends, or stop it above.");
	});

	test("start labels say when a step runs again", () => {
		expect(startLabel("learn", false)).toBe("Learn…");
		expect(startLabel("learn", true)).toBe("Learn again…");
		expect(startLabel("eval", true)).toBe("Run again…");
		expect(startLabel("translate", true)).toBe("Translate…");
	});

	test("a plan gives the chapters and the estimate, or says there is nothing to send", () => {
		expect(planText({ jobs: 462, blocked: 0, estimateUsd: 16.6 })).toBe(
			"Sends 462 chapters, estimated $16.60. A rough estimate until the first chapters finish.",
		);
		expect(planText({ jobs: 0, blocked: 0, estimateUsd: 0 })).toMatch(/^Nothing to send/);
		expect(planText({ jobs: 3, blocked: 2, estimateUsd: 0.1 })).toBe(
			"Sends 3 chapters, estimated $0.100. 2 chapters are recorded as blocked at no cost: the content check blocks them, so nothing is sent.",
		);
		expect(planText({ jobs: 0, blocked: 1, estimateUsd: 0 })).toMatch(
			/^Nothing is sent\. 1 chapter is recorded as blocked at no cost/,
		);
		expect(budgetLine(12)).toBe(
			"The run pauses when this novel's spend reaches the budget of $12.00.",
		);
		expect(needsPrepassText(0)).toBeNull();
		expect(needsPrepassText(1)).toBe(
			"1 chapter has no current notes and will be skipped. Run the prepass first to include it.",
		);
		expect(needsPrepassText(37)).toMatch(/^37 chapters have no current notes/);
	});

	test("the chapter range is checked against the book", () => {
		expect(rangeProblem(11, 30, 30)).toBeNull();
		expect(rangeProblem(0, 3, 30)).toMatch(/whole chapter numbers/);
		expect(rangeProblem(12, 11, 30)).toMatch(/must come before/);
		expect(rangeProblem(1, 31, 30)).toBe("The book has 30 raw chapters.");
	});

	test("the last run: finished, stopped with cut-off chapters, paused, ended early, going", () => {
		expect(lastRunText(run("finished"))).toEqual({
			text: "Last run: Translate run 14, finished at 09:41.",
			warn: null,
		});
		const end: RunEnd = {
			command: "translate",
			runId: 14,
			at: 0,
			outcome: "stopped",
			snapshot: snapshot(2),
			failures: [],
			lines: [],
		};
		expect(lastRunText(run("stopped"), { end })).toEqual({
			text: "Last run: Translate run 14, stopped at 09:41.",
			warn: "2 chapters were cut off and may still be billed.",
		});
		expect(lastRunText(run("stopped"), { end: { ...end, runId: 13 } }).warn).toBeNull();
		expect(lastRunText(run("paused")).text).toMatch(/paused at 09:41\. Start the step/);
		expect(lastRunText(run("paused"), { clearance: true }).text).toMatch(
			/The steps above continue it\.$/,
		);
		expect(lastRunText(run("finished"), { timeOf: () => null }).text).toBe(
			"Last run: Translate run 14, finished.",
		);
		expect(lastRunText(run("error", { command: "align" })).text).toBe(
			"Last run: Align run 14, ended early at 09:41.",
		);
		expect(lastRunText(run(null)).text).toBe("Translate run 14 is going now. It started at 09:10.");
	});

	test("a run that did not finish warns that calls may still be billed", () => {
		const line = lastRunText(run(null, { didNotFinish: true, endedAt: null }));
		expect(line.text).toBe(
			"Last run: Translate run 14, started at 09:10, did not finish. Tsuzuki was closed while it ran.",
		);
		expect(line.warn).toMatch(/may still be billed/);
	});

	test("start errors lose their terminal commands", () => {
		expect(startProblemText(new Error("No glossary yet. Run `tsuzuki learn` first."))).toBe(
			"Nothing is learned yet. Run Learn first.",
		);
		expect(startProblemText(new Error("No alignment yet. Run `tsuzuki align` first."))).toBe(
			"The chapters are not paired yet. Pair them on the Alignment page first.",
		);
		expect(
			startProblemText(
				new Error(
					'What was learned is out of date: the alignment changed. Run "tsuzuki learn", then "tsuzuki prepass".',
				),
			),
		).toBe("What was learned is out of date: the alignment changed. Run Learn, then Prepass.");
		expect(
			startProblemText(
				new Error(
					'This novel folder was used with TSUZUKI_ENGINE=fake, so its content checks are fake. Start a new folder with "tsuzuki init" before using a real engine.',
				),
			),
		).toMatch(/Start a new novel to translate for real\.$/);
		expect(
			startProblemText(
				new Error(
					"Engine openai-api is unavailable (OPENAI_API_KEY is not set). Set OPENAI_API_KEY. Or point the `translate` block of tsuzuki.json at another engine (`tsuzuki init --provider claude` sets up a new novel for Claude).",
				),
			),
		).toBe(
			"openai-api is not ready (OPENAI_API_KEY is not set). In the terminal: Set OPENAI_API_KEY. Then close Tsuzuki and start it again.",
		);
		expect(startProblemText(new Error('Something else. Run "tsuzuki prepass" now.'))).toBe(
			"Something else. Run Prepass now.",
		);
		expect(
			startProblemText(
				new Error(
					"Another tsuzuki command (translate, started 09:10) is using this novel. Wait for it, or stop it first.",
				),
			),
		).toMatch(/^Another tsuzuki command/);
	});

	test("run notices and closing lines in page words, without paths or commands", () => {
		expect(
			pageWords(
				"Warning: 3 chapters in range have no current prepass notes and were skipped until a successful `tsuzuki prepass` checks them: 4, 5, 6",
			),
		).toBe(
			"3 chapters have no current notes and were skipped. Run the prepass, then this step again, to include them.",
		);
		expect(pageWords("Report: /Users/x/novel/eval/report-4.md")).toBe(
			"The report is on the Eval page.",
		);
		expect(pageWords("EPUB: /Users/x/novel/out/book.epub")).toBe(
			"The EPUB was updated. The Export page has it.",
		);
		expect(pageWords("Glossary: 1 entries in /Users/x/novel/learned/glossary.json.")).toBe(
			"The glossary now has 1 entry, listed on the Glossary page.",
		);
		expect(
			pageWords(
				'The glossary was rebuilt because the alignment changed. Entries with "origin": "manual" were kept; other hand edits were not.',
			),
		).toBe(
			"The glossary was rebuilt because the alignment changed. Terms you set by hand were kept.",
		);
		expect(
			pageWords(
				"Both sides must be imported first. Run `tsuzuki import --raw <path> --human <path>`.",
			),
		).toBe("Import both the raw novel and the fan translation first.");
	});

	test("a plan after a raise says which chapters are kept and which are bought again (U20, U28)", () => {
		expect(restampLines({ restamped: 0, retranslated: 0 })).toEqual([]);
		expect(restampLines({ restamped: 7, retranslated: 3 })).toEqual([
			"7 chapters translated before are kept as they are, at no cost: what would be sent for them has not changed.",
			"3 chapters translated before are translated again, because what would be sent for them changed. They are in the count above.",
		]);
		expect(restampLines({ restamped: 1, retranslated: 0 })).toEqual([
			"1 chapter translated before is kept as it is, at no cost: what would be sent for it has not changed.",
		]);
		expect(restampLines({ restamped: 0, retranslated: 1 })).toEqual([
			"1 chapter translated before is translated again, because what would be sent for it changed. It is in the count above.",
		]);
	});

	test("a start refused because the plan changed says to look again, in page words (U28)", () => {
		expect(planChangedText).toBe(
			"What this run would send has changed since you confirmed it. Look at the numbers again, then start.",
		);
		expect(startProblemText(new Error(planChangedText))).toBe(planChangedText);
	});

	test("set-aside chapters, for the clearance card (U31)", () => {
		expect(setAsideText(0)).toBeNull();
		expect(setAsideText(1)).toBe(
			"1 translated chapter is set aside until Translate runs again. Its text is not shown or put in the EPUB until then.",
		);
		expect(setAsideText(12)).toBe(
			"12 translated chapters are set aside until Translate runs again. Their text is not shown or put in the EPUB until then.",
		);
	});
});

describe("Fable 2, 3 and 5 sentences", () => {
	const choice = {
		engine: "claude-api",
		model: "claude-haiku-5-5",
		effort: "low",
		thinking: "off",
	} as const;
	const plan = (holdoutChange: LearnPlan["holdoutChange"]): LearnPlan => ({
		holdout: 8,
		models: [
			{ role: "cheap", choice, calls: 41, estimateUsd: 0.21 },
			{
				role: "translate",
				choice: { ...choice, model: "claude-sonnet-5-5" },
				calls: 1,
				estimateUsd: 0.4,
			},
		],
		estimateUsd: 0.61,
		holdoutChange,
	});

	test("each learn model, its calls and its estimate, and the total", () => {
		const [cheap, translate] = plan(null).models;
		if (!cheap || !translate) throw new Error("two models");
		expect(learnModelText(cheap)).toBe(
			"claude-haiku-5-5 on claude-api, low effort checks and reads each pair: at most 41 calls, about $0.210.",
		);
		expect(learnModelText(translate)).toMatch(
			/writes the style guide and the voices: at most 1 call, about \$0.400\.$/,
		);
		expect(learnTotalText(plan(null))).toBe(
			"About $0.610 in all. A reply already saved is not bought again.",
		);
	});

	test("a changed holdout names the chapters set aside and their cost, and says nothing otherwise", () => {
		expect(holdoutChangeText(plan(null))).toBeNull();
		expect(holdoutChangeText(plan({ chapters: 0, estimateUsd: 0 }))).toBeNull();
		expect(holdoutChangeText(plan({ chapters: 300, estimateUsd: 10.8 }))).toBe(
			"Keeping back a different number of chapters changes what is learned, so all 300 translated chapters are set aside. Translating them again costs about $10.80.",
		);
		expect(holdoutChangeText(plan({ chapters: 1, estimateUsd: 0.036 }))).toMatch(
			/so the translated chapter is set aside\. Translating it again costs about \$0\.036\.$/,
		);
	});

	test("chapters that need attention once nothing is pending", () => {
		expect(attentionText(46)).toBe("Done, 46 chapters need attention.");
		expect(attentionText(1)).toBe("Done, 1 chapter needs attention.");
		expect(allDoneAttentionText(3)).toBe(
			"Every step is done, but 3 chapters need attention. See Translate below.",
		);
	});
});
