// Translate and eval: the prompt builder, the chapter worker with its refusal
// handling, and the eval report.

export { holdoutRawIndexes, translateStart } from "./chapters.ts";
export {
	type EvalReportOptions,
	type EvalRow,
	type JudgeOutcome,
	type JudgePlan,
	type JudgeScores,
	type Mistranslation,
	planJudge,
	writeEvalReport,
} from "./eval.ts";
export {
	type EvalChapterNumbers,
	type EvalFacts,
	evalStampPath,
	type PublishedEval,
	publishEval,
	releasedEvalRun,
	type SavedEvalChapter,
	savedEvalChapter,
	withdrawEvalRecord,
} from "./eval-stamp.ts";
export { chapterOutput, writeChapterOutput } from "./output.ts";
export {
	buildChapterPrompt,
	buildPrefix,
	type ChapterPromptInput,
	coreGlossary,
	describeFinding,
} from "./prompt.ts";
export {
	type ChapterJob,
	chapterCost,
	contextOf,
	retryFindingsOf,
	type TranslateStepOptions,
	translateStep,
} from "./step.ts";
