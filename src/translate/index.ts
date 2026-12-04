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
	evalStampPath,
	type SavedEvalChapter,
	type SavedEvalRun,
	savedEvalRun,
} from "./eval-stamp.ts";
export {
	buildChapterPrompt,
	buildPrefix,
	type ChapterPromptInput,
	coreGlossary,
	describeFinding,
} from "./prompt.ts";
export {
	type ChapterJob,
	contextOf,
	retryFindingsOf,
	type TranslateStepOptions,
	translateStep,
} from "./step.ts";
