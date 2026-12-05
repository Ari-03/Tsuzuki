// What each command does without a terminal. The CLI and the web UI both call
// this layer; neither reaches the pipeline's safety rules any other way.

// What align's callers need to read its result, and who holds a novel's lock.
// Read-only helpers the web UI's views use, so ui/ reaches the pipeline only through src/app.
export {
	type AlignOverride,
	assertClearance,
	notesCurrent,
	prepassFrom,
	WEAK_CONFIDENCE,
} from "../knowledge/index.ts";
export { type LockStatus, lockStatus, novelRevision } from "../store/index.ts";
export { HOLDOUT_META_KEY, rangeOf } from "../translate/chapters.ts";
export {
	describeFinding,
	type EvalChapterNumbers,
	type EvalFacts,
	evalStampPath,
	holdoutRawIndexes,
	type PublishedEval,
	releasedEvalRun,
	type SavedEvalChapter,
	translateStart,
} from "../translate/index.ts";
export {
	type DriveOptions,
	driveStep,
	FinishFailed,
	type JobFailure,
	type JobOutcome,
	type RunMeter,
	type StepOutcome,
} from "./drive.ts";
export {
	ENGINE_SETUP,
	type EngineReadiness,
	engineReport,
	FAKE_ENGINE_META_KEY,
	markFakeUse,
	noEngineSentence,
	requireEngine,
	workspaceEngines,
} from "./engines.ts";
export {
	type BookChapter,
	type BookContents,
	bookContents,
	type EpubCounts,
	type EpubItem,
	type EpubManifest,
	type EpubState,
	type ExportHooks,
	type ExportNovelOptions,
	type ExportOptions,
	type ExportResult,
	epubState,
	exportBook,
	exportNovel,
	withdrawUnreleased,
} from "./export.ts";
export {
	type AlignNovelOptions,
	type AlignResult,
	alignNovel,
	createNovel,
	importSides,
	isNovelProvider,
	isSourceLang,
	type NewNovel,
	type NovelProvider,
	PROVIDERS,
	requireBothSides,
	type SideImport,
	SOURCE_LANGS,
} from "./novel.ts";
export { type ReleasedLearned, releasedLearned } from "./release.ts";
export {
	type AlignPlan,
	type AlignRequest,
	alignLines,
	describeGroup,
	InvalidOverride,
	type LearnModelPlan,
	type LearnPlan,
	needsPrepassWarning,
	PlanChanged,
	type PreparedRun,
	planAlign,
	planLearn,
	planTranslate,
	prepareRun,
	type RunHooks,
	type RunOverrides,
	type RunReport,
	type RunRequest,
	type TranslatePlan,
	type TranslateRequest,
	withLearnedRead,
} from "./runs.ts";
export { type StatusReport, setAsideChapters, statusReport } from "./status.ts";
