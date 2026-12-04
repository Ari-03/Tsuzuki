// The published eval report (ADR 0002). `eval/report-<runId>.json` holds the
// clearance generation the eval step read first, the report's markdown, its
// cost facts and each held-out chapter's eval translation, in one atomic
// write, so the report and its record can never come from two writes.
// `report-<runId>.md` and the side-by-side files under `eval/<runId>/` are
// copies for reading in an editor; the UI reads only the record, through
// `releasedEvalRun`. A record older than the counter may quote a chapter
// blocked since, so only its numbers are released, and `withdrawEvalRecord`
// rewrites it on disk down to those numbers. Every file here is recorded as
// Tsuzuki's with the hash of what it published (src/store/managed.ts).

import { join, resolve } from "node:path";
import { readInside } from "../core/fs.ts";
import type { ManagedFile, SavedTranslation, Workspace } from "../core/store.ts";
import type { EngineId, TranslationStatus } from "../core/types.ts";
import { novelPath, removeManaged, withManagedFiles, writeManaged } from "../store/index.ts";
import { describeFinding } from "./prompt.ts";

/** One held-out chapter's released eval translation in a published run. `text` is null for a row without text. */
export type SavedEvalChapter = {
	rawIndex: number;
	status: TranslationStatus;
	engine: EngineId;
	model: string;
	costUsd: number;
	costIsEstimate: boolean;
	text: string | null;
	/** Findings that flagged the chapter, and those QC only reported, in words. */
	problems: string[];
	warnings: string[];
};

/** The numbers of an eval report's cost section. `hasEstimate` is true when any measured cost was priced by estimate. */
export type EvalFacts = {
	chapters: number;
	/** The engines and models that answered, joined for display; null when no chapter has a row. */
	models: string | null;
	measuredUsd: number;
	perChapterUsd: number | null;
	per1kUsd: number | null;
	cacheShare: number | null;
	leftChapters: number;
	projectedUsd: number | null;
	hasEstimate: boolean;
};

/** A published eval report: the generation it was built at, its markdown, its numbers and its chapters. */
export type PublishedEval = {
	generation: number;
	markdown: string;
	facts: EvalFacts;
	chapters: SavedEvalChapter[];
};

/** A chapter of a record that is not released: its numbers, without text or findings. */
export type EvalChapterNumbers = Omit<SavedEvalChapter, "text" | "problems" | "warnings">;

/** Where run `runId`'s record lives. */
export const evalStampPath = (evalDir: string, runId: number) =>
	join(evalDir, `report-${runId}.json`);

/** The record's form of a released eval row. */
export function savedEvalChapter(translation: SavedTranslation): SavedEvalChapter {
	const withText = translation.status === "done" || translation.status === "flagged";
	const findings = withText ? translation.findings : [];
	return {
		rawIndex: translation.rawIndex,
		status: translation.status,
		engine: translation.engine,
		model: translation.model,
		costUsd: translation.costUsd,
		costIsEstimate: translation.costIsEstimate,
		text: withText ? translation.text : null,
		problems: findings.filter((f) => f.severity === "flag").map(describeFinding),
		warnings: findings.filter((f) => f.severity === "warn").map(describeFinding),
	};
}

/**
 * Publishes run `runId`'s report: the record first, in one atomic write, then
 * the side-by-side files and the markdown copy. `sideFiles` are file names
 * under `eval/<runId>/` (each named by its group's first raw chapter) with
 * their content. A report rewritten in place deletes the side files it wrote
 * before and no longer writes (groups blocked since); anything else in the
 * folder is the owner's and stays. Runs inside `withManagedFiles`. Returns
 * the markdown copy's path.
 */
export function publishEval(
	workspace: Workspace,
	runId: number,
	report: PublishedEval,
	sideFiles: { name: string; content: string }[],
): Promise<string> {
	return withManagedFiles(workspace, async () => {
		const { root, evalDir } = workspace.paths;
		await writeManaged(
			workspace,
			evalStampPath(evalDir, runId),
			{ kind: "eval-record", runId, rawIndex: null },
			`${JSON.stringify(report)}\n`,
		);
		const sideDir = join(evalDir, String(runId));
		const written = new Set(sideFiles.map(({ name }) => novelPath(root, join(sideDir, name))));
		for (const file of workspace.store.managedFiles()) {
			if (file.kind === "eval-side" && file.runId === runId && !written.has(file.path)) {
				await removeManaged(workspace, file);
			}
		}
		for (const { name, content } of sideFiles) {
			const rawFrom = Number.parseInt(name, 10);
			const rawIndex = Number.isNaN(rawFrom) ? null : rawFrom;
			await writeManaged(
				workspace,
				join(sideDir, name),
				{ kind: "eval-side", runId, rawIndex },
				content,
			);
		}
		const markdownPath = join(evalDir, `report-${runId}.md`);
		await writeManaged(
			workspace,
			markdownPath,
			{ kind: "eval-report", runId, rawIndex: null },
			report.markdown,
		);
		return markdownPath;
	});
}

const ENGINES: readonly EngineId[] = ["claude-api", "openai-api", "claude-plan"];
const STATUSES: readonly TranslationStatus[] = ["done", "flagged", "refused", "blocked"];

const isRecord = (value: unknown): value is object => typeof value === "object" && value !== null;
const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");
const isNumberOrNull = (value: unknown) => value === null || typeof value === "number";

function isChapterNumbers(value: unknown): value is EvalChapterNumbers {
	if (!isRecord(value)) return false;
	const field = (key: keyof EvalChapterNumbers): unknown => Reflect.get(value, key);
	return (
		typeof field("rawIndex") === "number" &&
		STATUSES.some((status) => status === field("status")) &&
		ENGINES.some((engine) => engine === field("engine")) &&
		typeof field("model") === "string" &&
		typeof field("costUsd") === "number" &&
		typeof field("costIsEstimate") === "boolean"
	);
}

function isSavedChapter(value: unknown): value is SavedEvalChapter {
	if (!isChapterNumbers(value)) return false;
	const field = (key: keyof SavedEvalChapter): unknown => Reflect.get(value, key);
	const text = field("text");
	return (
		(text === null || typeof text === "string") &&
		isStrings(field("problems")) &&
		isStrings(field("warnings"))
	);
}

function isFacts(value: unknown): value is EvalFacts {
	if (!isRecord(value)) return false;
	const field = (key: keyof EvalFacts): unknown => Reflect.get(value, key);
	const models = field("models");
	return (
		typeof field("chapters") === "number" &&
		(models === null || typeof models === "string") &&
		typeof field("measuredUsd") === "number" &&
		isNumberOrNull(field("perChapterUsd")) &&
		isNumberOrNull(field("per1kUsd")) &&
		isNumberOrNull(field("cacheShare")) &&
		typeof field("leftChapters") === "number" &&
		isNumberOrNull(field("projectedUsd")) &&
		typeof field("hasEstimate") === "boolean"
	);
}

/**
 * What `withdrawEvalRecord` leaves of a record that is no longer current: its
 * numbers, with no markdown, chapter text or findings. `generation` is null
 * for a round-2 stamp, which never had facts.
 */
type WithdrawnEval = {
	withdrawn: true;
	generation: number | null;
	facts: EvalFacts | null;
	chapters: EvalChapterNumbers[];
};

/**
 * The record at `path` as saved: a published report, a round-2 stamp
 * (generation and chapters only), or a withdrawn one.
 */
function readRecord(
	workspace: Workspace,
	path: string,
):
	| { kind: "published"; report: PublishedEval }
	| { kind: "older"; chapters: SavedEvalChapter[] }
	| { kind: "withdrawn"; record: WithdrawnEval }
	| null {
	const bytes = readInside(workspace.paths.root, path);
	if (bytes === null) return null;
	let value: unknown;
	try {
		value = JSON.parse(bytes.toString("utf8"));
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	const generation: unknown = Reflect.get(value, "generation");
	const markdown: unknown = Reflect.get(value, "markdown");
	const facts: unknown = Reflect.get(value, "facts");
	const chapters: unknown = Reflect.get(value, "chapters");
	if (Reflect.get(value, "withdrawn") === true) {
		if (!Array.isArray(chapters) || !chapters.every(isChapterNumbers)) return null;
		if (!(generation === null || typeof generation === "number")) return null;
		if (!(facts === null || isFacts(facts))) return null;
		return { kind: "withdrawn", record: { withdrawn: true, generation, facts, chapters } };
	}
	if (!Array.isArray(chapters) || !chapters.every(isSavedChapter)) return null;
	if (typeof generation === "number" && typeof markdown === "string" && isFacts(facts)) {
		return { kind: "published", report: { generation, markdown, facts, chapters } };
	}
	return { kind: "older", chapters };
}

const numbersOf = ({ text, problems, warnings, ...numbers }: SavedEvalChapter) => numbers;

/**
 * Run `runId`'s published report, read through `readInside`, when its
 * generation is the store's: `current` true with the whole record. A record
 * built at an older generation gives its numbers alone, with the reason the
 * generation moved. A stamp written before reports were published as one
 * record gives its chapters' numbers and no facts. Null when there is no
 * record or it cannot be read. Throws a plain sentence when the record is a
 * link that leads out of the novel folder. Synchronous, so a read-only view
 * can call it.
 */
export function releasedEvalRun(
	workspace: Workspace,
	runId: number,
):
	| { current: true; report: PublishedEval }
	| { current: false; reason: string; facts: EvalFacts | null; chapters: EvalChapterNumbers[] }
	| null {
	const record = readRecord(workspace, evalStampPath(workspace.paths.evalDir, runId));
	if (record === null) return null;
	const { store } = workspace;
	const older = "it was made by an older Tsuzuki";
	if (record.kind === "older") {
		return { current: false, reason: older, facts: null, chapters: record.chapters.map(numbersOf) };
	}
	if (record.kind === "withdrawn") {
		const { generation, facts, chapters } = record.record;
		const reason =
			generation === null ? older : (store.clearanceReason() ?? "the clearance changed");
		return { current: false, reason, facts, chapters };
	}
	const { report } = record;
	if (report.generation === store.clearance()) return { current: true, report };
	return {
		current: false,
		reason: store.clearanceReason() ?? "the clearance changed",
		facts: report.facts,
		chapters: report.chapters.map(numbersOf),
	};
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Keeps a recorded eval record (`file`, of kind `eval-record`) only as far as
 * it is released: a record that is not current (built at an older generation,
 * or a round-2 stamp) is rewritten, in one atomic write, down to its facts and
 * its chapters' numbers, so no markdown, chapter text or finding of it stays
 * on disk. When that rewrite fails the record is deleted instead (U54): it is
 * Tsuzuki's own derived file, and its numbers are lost only then. A record
 * that cannot be read is deleted too, while it is still the file Tsuzuki
 * wrote (`removeManaged`). Call it inside `withManagedFiles` (withdrawal's
 * turn). True when the record is current, so its copies may stay. Throws when the
 * full text stays on disk because the delete failed as well.
 */
export async function withdrawEvalRecord(
	workspace: Workspace,
	file: ManagedFile,
): Promise<boolean> {
	const path = resolve(workspace.paths.root, file.path);
	let record: ReturnType<typeof readRecord>;
	try {
		record = readRecord(workspace, path);
	} catch {
		await removeManaged(workspace, file);
		return false;
	}
	if (record === null || record.kind === "withdrawn") return false;
	if (record.kind === "published" && record.report.generation === workspace.store.clearance()) {
		return true;
	}
	const withdrawn: WithdrawnEval =
		record.kind === "published"
			? {
					withdrawn: true,
					generation: record.report.generation,
					facts: record.report.facts,
					chapters: record.report.chapters.map(numbersOf),
				}
			: {
					withdrawn: true,
					generation: null,
					facts: null,
					chapters: record.chapters.map(numbersOf),
				};
	try {
		await writeManaged(workspace, path, file, `${JSON.stringify(withdrawn)}\n`);
	} catch (rewrite) {
		try {
			await removeManaged(workspace, file);
		} catch (remove) {
			throw new Error(
				`${file.path} still holds the text of a report that is no longer current: rewriting it failed (${message(rewrite)}), and so did deleting it (${message(remove)}).`,
			);
		}
	}
	return false;
}
