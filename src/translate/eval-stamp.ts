// The eval report's stamp (ADR 0001): `eval/report-<runId>.json`, written by
// `writeEvalReport` after the report itself. It holds the clearance generation
// the eval step read first and each held-out chapter's eval translation as the
// run saw it. A report without a readable stamp, or with an older generation,
// may quote a chapter that is blocked now, so readers withhold its text.

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../core/fs.ts";
import type { EngineId, Translation, TranslationStatus } from "../core/types.ts";
import { describeFinding } from "./prompt.ts";

/** One held-out chapter's eval translation in a saved run. `text` is null without one, or when the chapter was blocked. */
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

/** A saved eval run: the generation its report was built at, and its chapters. */
export type SavedEvalRun = { generation: number; chapters: SavedEvalChapter[] };

/** Where run `runId`'s stamp lives. A server checks it stays inside the novel before `savedEvalRun`. */
export const evalStampPath = (evalDir: string, runId: number) =>
	join(evalDir, `report-${runId}.json`);

/** The saved form of `translation`. `clean` false drops its text: the chapter's notes block it. */
export function savedEvalChapter(translation: Translation, clean: boolean): SavedEvalChapter {
	const withText = translation.status === "done" || translation.status === "flagged";
	const findings = withText ? translation.findings : [];
	return {
		rawIndex: translation.rawIndex,
		status: translation.status,
		engine: translation.engine,
		model: translation.model,
		costUsd: translation.costUsd,
		costIsEstimate: translation.costIsEstimate,
		text: withText && clean ? translation.text : null,
		problems: findings.filter((f) => f.severity === "flag").map(describeFinding),
		warnings: findings.filter((f) => f.severity === "warn").map(describeFinding),
	};
}

/** Removes a run's stamp, so a report rewritten in place is unstamped until it is complete. */
export const clearEvalStamp = (evalDir: string, runId: number) =>
	rm(evalStampPath(evalDir, runId), { force: true });

/** Writes a run's stamp. Called last, after the report and its side-by-side files. */
export const writeEvalStamp = (evalDir: string, runId: number, run: SavedEvalRun) =>
	writeFileAtomic(evalStampPath(evalDir, runId), `${JSON.stringify(run)}\n`);

const ENGINES: readonly EngineId[] = ["claude-api", "openai-api", "claude-plan"];
const STATUSES: readonly TranslationStatus[] = ["done", "flagged", "refused", "blocked"];

const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

function isSavedChapter(value: unknown): value is SavedEvalChapter {
	if (typeof value !== "object" || value === null) return false;
	const field = (key: keyof SavedEvalChapter): unknown => Reflect.get(value, key);
	const text = field("text");
	return (
		typeof field("rawIndex") === "number" &&
		STATUSES.some((status) => status === field("status")) &&
		ENGINES.some((engine) => engine === field("engine")) &&
		typeof field("model") === "string" &&
		typeof field("costUsd") === "number" &&
		typeof field("costIsEstimate") === "boolean" &&
		(text === null || typeof text === "string") &&
		isStrings(field("problems")) &&
		isStrings(field("warnings"))
	);
}

/**
 * A run's stamp, or null when it is missing or unreadable (an older report:
 * treat it as stale). Synchronous, so a read-only view can call it.
 */
export function savedEvalRun(evalDir: string, runId: number): SavedEvalRun | null {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(evalStampPath(evalDir, runId), "utf8"));
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const generation: unknown = Reflect.get(value, "generation");
	const chapters: unknown = Reflect.get(value, "chapters");
	return typeof generation === "number" && Array.isArray(chapters) && chapters.every(isSavedChapter)
		? { generation, chapters }
		: null;
}
