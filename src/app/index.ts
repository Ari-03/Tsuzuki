// What each command does without a terminal. The CLI and the web UI both call
// this layer; neither reaches the pipeline's safety rules any other way.

// What align's callers need to read its result, and who holds a novel's lock.
// Read-only helpers the web UI's views use, so ui/ reaches the pipeline only through src/app.
export {
	type AlignOverride,
	BudgetReached,
	notesCurrent,
	prepassFrom,
	WEAK_CONFIDENCE,
} from "../knowledge/index.ts";
export { type LockStatus, lockStatus } from "../store/index.ts";
export { HOLDOUT_META_KEY, rangeOf } from "../translate/chapters.ts";
export {
	describeFinding,
	evalStampPath,
	holdoutRawIndexes,
	type SavedEvalChapter,
	type SavedEvalRun,
	savedEvalRun,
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
	requireEngine,
	workspaceEngines,
} from "./engines.ts";
export {
	type EpubBuild,
	type EpubCounts,
	type ExportNovelOptions,
	type ExportOptions,
	type ExportResult,
	epubBuild,
	epubCurrent,
	exportBook,
	exportNovel,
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
	type SideImport,
	SOURCE_LANGS,
} from "./novel.ts";
export {
	InvalidOverride,
	needsPrepassWarning,
	type PreparedRun,
	planTranslate,
	prepareRun,
	type RunHooks,
	type RunOverrides,
	type RunReport,
	type RunRequest,
	type TranslatePlan,
	type TranslateRequest,
} from "./runs.ts";
export { type StatusReport, statusReport } from "./status.ts";
