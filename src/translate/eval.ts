// The eval report (ARCHITECTURE section 11): cost, deterministic scores and
// optional judge scores for the holdout, plus side-by-side files to read.

import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../core/fs.ts";
import { costUsd } from "../core/pricing.ts";
import type { Store, Workspace } from "../core/store.ts";
import {
	type ChapterRange,
	isClean,
	type ModelChoice,
	type QcFinding,
	type Translation,
	type TranslationStatus,
	ZERO_USAGE,
} from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import { EngineError, type EngineProvider, type JsonSchema } from "../engines/engine.ts";
import { chapterFileName } from "../ingest/index.ts";
import { isSendable } from "../knowledge/index.ts";
import { chrF, matchGlossary, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, rangeOf, translateStart } from "./chapters.ts";
import {
	clearEvalStamp,
	type SavedEvalChapter,
	savedEvalChapter,
	writeEvalStamp,
} from "./eval-stamp.ts";
import { describeFinding } from "./prompt.ts";
import { estimateTokens, sameChoice } from "./step.ts";

/** One mistranslation the judge pointed out. */
export type Mistranslation = { source: string; machine: string; problem: string };

/** What the judge returns for one chapter. Scores are integers 1–5. */
export type JudgeScores = {
	accuracy: number;
	fluency: number;
	styleMatch: number;
	mistranslations: Mistranslation[];
};

/** The judge's verdict, or why there is none for a chapter that was judged. */
export type JudgeOutcome = ({ kind: "scored" } & JudgeScores) | { kind: "failed"; error: string };

/**
 * One holdout chapter in the eval report. Length ratio, chrF and the judge are
 * scored once per aligned group (all its raw chapters against all its human
 * chapters) and repeated on each of the group's rows; they are null unless
 * every raw chapter of the group has text. An unsendable group's judge
 * verdict is `failed` either way.
 */
export type EvalRow = {
	rawIndex: number;
	/** Raw chapters of the aligned group this chapter belongs to. */
	group: ChapterRange;
	title: string;
	status: TranslationStatus;
	engine: string;
	model: string;
	findings: QcFinding[];
	/** Locked glossary entries found in the source, and how many the output rendered. */
	glossary: { locked: number; rendered: number; share: number | null };
	/** Machine chars ÷ human chars of the chapter's aligned group. */
	lengthRatio: number | null;
	/** chrF (0..1) against the human text of the chapter's aligned group. */
	chrF: number | null;
	sourceChars: number;
	costUsd: number;
	costPer1kChars: number | null;
	/** Null when the judge was not asked, or its group is sendable but lacks text. */
	judge: JudgeOutcome | null;
};

/**
 * Options of `writeEvalReport`. Only rows requested with `choice` are scored.
 * `judge` null skips the paid judge calls. `generation` is the eval step's
 * clearance generation: only rows built at it are sent to the judge.
 */
export type EvalReportOptions = {
	choice: ModelChoice;
	judge: { engines: EngineProvider; choice: ModelChoice; signal: AbortSignal } | null;
	generation: number;
};

const JUDGE_PREFIX = `You review an English machine translation of a web novel chapter against the source text and the human fan translation of the same chapter.

Score the machine translation from 1 (poor) to 5 (excellent), as whole numbers:
- accuracy: does it say what the source says, with nothing added or left out?
- fluency: does it read as natural English prose?
- styleMatch: does it match the human translation's tone, names and conventions?

List specific mistranslations: the source snippet, the machine rendering, and what is wrong. Leave the list empty when there are none. Do not list differences of wording that keep the meaning.
`;

const JUDGE_SCHEMA: JsonSchema = {
	type: "object",
	additionalProperties: false,
	required: ["accuracy", "fluency", "styleMatch", "mistranslations"],
	properties: {
		accuracy: { type: "integer" },
		fluency: { type: "integer" },
		styleMatch: { type: "integer" },
		mistranslations: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["source", "machine", "problem"],
				properties: {
					source: { type: "string" },
					machine: { type: "string" },
					problem: { type: "string" },
				},
			},
		},
	},
};

const JUDGE_MAX_OUTPUT_TOKENS = 4_000;

const NOT_SENT =
	"not sent: a raw chapter of the group, or one its translation was built from, is flagged, refused by the content check, or unchecked";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isScore = (value: unknown) =>
	typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5;

const isMistranslation = (value: unknown): value is Mistranslation =>
	isRecord(value) &&
	typeof value.source === "string" &&
	typeof value.machine === "string" &&
	typeof value.problem === "string";

function isJudgeScores(value: unknown): value is JudgeScores {
	return (
		isRecord(value) &&
		isScore(value.accuracy) &&
		isScore(value.fluency) &&
		isScore(value.styleMatch) &&
		Array.isArray(value.mistranslations) &&
		value.mistranslations.every(isMistranslation)
	);
}

/** The judge's request body for one group: source, fan translation and machine translation. */
const judgeBody = (source: string, human: string, machine: string) =>
	`## Source\n\n${source}\n\n## Human translation\n\n${human.trim()}\n\n## Machine translation\n\n${machine}\n`;

// A parsed verdict is kept in meta under this key, so an eval resumed after a budget pause
// skips it. The key names the whole judge choice: another effort or thinking mode judges anew.
function judgeKey(choice: ModelChoice, body: string): string {
	const { engine, model, effort, thinking } = choice;
	return `eval-judge:${createHash("sha256").update(`${engine}\n${model}\n${effort}\n${thinking}\n${JUDGE_PREFIX}\n${body}`).digest("hex")}`;
}

// The verdict saved under `key`, or null when there is none to reuse.
function savedVerdict(store: Store, key: string): JudgeScores | null {
	const saved = store.getMeta(key);
	const scores: unknown = saved === null ? null : JSON.parse(saved);
	return isJudgeScores(scores) ? scores : null;
}

// A rough guess at a judge reply's length in tokens, for the plan's estimate.
const JUDGE_OUTPUT_ESTIMATE = 1_500;

const chars = (text: string) => [...text.trim()].length;
const withoutTitle = (markdown: string) => markdown.replace(/^\s*#[^\n]*(?:\n|$)/, "");
const usd = (value: number) => `$${value.toFixed(value < 1 ? 4 : 2)}`;
const pct = (value: number | null) => (value === null ? "–" : `${Math.round(value * 100)}%`);
const num = (value: number | null, digits = 2) => (value === null ? "–" : value.toFixed(digits));

/** What the judge of an eval would be asked: how many paid calls, and their estimated cost. */
export type JudgePlan = { calls: number; estimateUsd: number; choice: ModelChoice };

/**
 * The judge calls `writeEvalReport` would make once the eval has translated
 * `translating`, without a call or a write: one per held-out group it would
 * send (sendable, every raw chapter with text built at `generation` for
 * `choice`) whose verdict is not saved yet. A group with a chapter in
 * `translating` always needs a call, since its text will be new; its machine
 * translation is guessed at the length of the fan translation.
 */
export function planJudge(
	workspace: Workspace,
	options: {
		choice: ModelChoice;
		judge: ModelChoice;
		generation: number;
		translating: ReadonlySet<number>;
	},
): JudgePlan {
	const { store } = workspace;
	const holdout = new Set(holdoutRawIndexes(store));
	const estimate = (body: string) =>
		costUsd(options.judge.model, {
			...ZERO_USAGE,
			inputUncached: estimateTokens(`${JUDGE_PREFIX}\n${body}`),
			output: JUDGE_OUTPUT_ESTIMATE,
		});
	const plan: JudgePlan = { calls: 0, estimateUsd: 0, choice: options.judge };
	for (const { raw, human: humanRange } of store.getAlignment()) {
		if (!raw || !humanRange || !holdout.has(raw.from) || !isSendable(store, raw)) continue;
		const human = rangeOf(humanRange.from, humanRange.to)
			.map((i) => store.getChapter("human", i)?.text ?? "")
			.join("\n\n");
		const sources: string[] = [];
		const machine: string[] = [];
		let fresh = false;
		for (const rawIndex of rangeOf(raw.from, raw.to)) {
			const chapter = store.getChapter("raw", rawIndex);
			if (!chapter) break;
			sources.push(chapter.text.trim());
			if (options.translating.has(rawIndex)) {
				fresh = true;
				continue;
			}
			const found = store.currentTranslation(rawIndex, "eval");
			if (!found || !sameChoice(found.requested, options.choice)) break;
			if (found.status !== "done" && found.status !== "flagged") break;
			if (found.generation !== options.generation) break;
			machine.push(withoutTitle(found.text).trim());
		}
		// Not every chapter of the group will have current text, so the report does not judge it.
		if (sources.length !== raw.to - raw.from + 1) continue;
		if (!fresh && machine.length !== sources.length) continue;
		const sourceText = sources.join("\n\n");
		if (fresh) {
			plan.calls++;
			plan.estimateUsd += estimate(judgeBody(sourceText, human, human.trim()));
			continue;
		}
		const body = judgeBody(sourceText, human, machine.join("\n\n"));
		if (savedVerdict(store, judgeKey(options.judge, body)) !== null) continue;
		plan.calls++;
		plan.estimateUsd += estimate(body);
	}
	return plan;
}

/**
 * Scores the current eval translations of the holdout that were requested
 * with `options.choice`, and writes `eval/report-<runId>.md`, one
 * `eval/<runId>/NNNN.md` per aligned group whose raw chapters are all clean
 * (named by its first raw chapter; the folder is replaced as a whole), then
 * the stamp `eval/report-<runId>.json` (eval-stamp.ts). With `judge`, asks
 * the judge model once about every group whose raw
 * chapters all have text and are sendable, and whose eval rows were all built
 * at `options.generation` (their output may echo their prompts); it
 * records those calls in the ledger as `eval-judge`. A group that fails either
 * test is never sent, with or without text; its verdict is `failed` with the
 * reason, and the report lists it under "Judge failures" even when none of its
 * chapters has an eval row.
 */
export async function writeEvalReport(
	workspace: Workspace,
	runId: number,
	options: EvalReportOptions,
): Promise<{ reportPath: string; rows: EvalRow[] }> {
	const { store, config, paths } = workspace;
	const { generation } = options;
	const glossary = workspace.loadLearned()?.glossary ?? null;
	const alignment = store.getAlignment();
	const rawCount = store.chapterCount("raw");
	const holdout = new Set(holdoutRawIndexes(store));
	const judge = options.judge;
	const judgeEngine = judge ? judge.engines(judge.choice.engine) : null;
	if (judgeEngine?.kind === "unavailable") {
		throw new Error(`Judge engine ${judgeEngine.id} is unavailable: ${judgeEngine.reason}`);
	}

	const rows: EvalRow[] = [];
	// Unsendable groups with no eval row at all, listed under the judge failures only.
	const unsentGroups: ChapterRange[] = [];
	const sideBySide: { rawIndex: number; content: string }[] = [];
	const translations: Translation[] = [];
	// Each row's translation as the stamp records it, for the reader's link to this run.
	const savedChapters: SavedEvalChapter[] = [];
	for (const { raw, human: humanRange } of alignment) {
		if (!raw || !humanRange || !holdout.has(raw.from)) continue;
		const human = rangeOf(humanRange.from, humanRange.to)
			.map((i) => store.getChapter("human", i)?.text ?? "")
			.join("\n\n");
		const groupRows: EvalRow[] = [];
		const sources: string[] = [];
		const machine: (string | null)[] = [];
		// Every row must be current before the group is sent.
		let current = true;
		for (const rawIndex of rangeOf(raw.from, raw.to)) {
			const found = store.currentTranslation(rawIndex, "eval");
			const translation = found && sameChoice(found.requested, options.choice) ? found : null;
			const chapter = store.getChapter("raw", rawIndex);
			if (!chapter) continue;
			sources.push(chapter.text.trim());
			const text =
				translation?.status === "done" || translation?.status === "flagged"
					? translation.text
					: null;
			machine.push(text);
			if (!translation) continue;
			if (translation.generation !== generation) current = false;
			translations.push(translation);
			savedChapters.push(savedEvalChapter(translation, isClean(store.getNotes(rawIndex))));
			const findings =
				translation.status === "done" || translation.status === "flagged"
					? translation.findings
					: [];
			const sourceChars = chars(stripRuby(chapter.text));
			const locked = glossary
				? matchGlossary(chapter.text, glossary).filter((m) => m.entry.status === "locked").length
				: 0;
			const missing = findings.filter(
				(f) => f.check === "glossary-missing" && f.severity === "flag",
			).length;
			const rendered = text === null ? 0 : Math.max(0, locked - missing);
			groupRows.push({
				rawIndex,
				group: raw,
				title: chapter.title,
				status: translation.status,
				engine: translation.engine,
				model: translation.model,
				findings,
				glossary: {
					locked,
					rendered,
					share: text !== null && locked > 0 ? rendered / locked : null,
				},
				lengthRatio: null,
				chrF: null,
				sourceChars,
				costUsd: translation.costUsd,
				costPer1kChars: sourceChars > 0 ? (translation.costUsd / sourceChars) * 1000 : null,
				judge: null,
			});
		}
		// Tested before completeness and before rows, so a blocked or unchecked group (no
		// text, or no row at all) still shows as not sent. A saved eval translation is no
		// clearance: notes flagged after it are honoured, and so is its stamp.
		const unsent =
			judge !== null && judgeEngine?.kind === "ready" && (!isSendable(store, raw) || !current);
		if (groupRows.length === 0) {
			if (unsent) unsentGroups.push(raw);
			continue;
		}

		// Group scores: only when every raw chapter of the group has text.
		const complete = machine.length === raw.to - raw.from + 1 && machine.every((t) => t !== null);
		const machineText = machine.flatMap((t) => (t === null ? [] : [withoutTitle(t).trim()]));
		const joined = machineText.join("\n\n");
		const sourceText = sources.join("\n\n");
		let verdict: JudgeOutcome | null = null;
		if (unsent) {
			verdict = { kind: "failed", error: NOT_SENT };
		} else if (judge && judgeEngine?.kind === "ready" && complete) {
			const body = judgeBody(sourceText, human, joined);
			const key = judgeKey(judge.choice, body);
			const savedScores = savedVerdict(store, key);
			if (savedScores !== null) {
				verdict = { kind: "scored", ...savedScores };
			} else {
				const result = await judgeEngine.engine.complete(
					requestFor(judge.choice, {
						purpose: "eval-judge",
						prefix: JUDGE_PREFIX,
						body,
						json: JUDGE_SCHEMA,
						maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS,
						cacheTtl: config.cacheTtl,
						generation,
						subjects: [raw],
					}),
					judge.signal,
				);
				store.addLedger([
					ledgerEntry(result, { runId, purpose: "eval-judge", rawIndex: raw.from }),
				]);
				try {
					const scores = parseJsonReply(result, isJudgeScores);
					store.setMeta(key, JSON.stringify(scores));
					verdict = { kind: "scored", ...scores };
				} catch (error) {
					if (!(error instanceof EngineError)) throw error;
					verdict = { kind: "failed", error: error.message };
				}
			}
		}
		const scores = {
			lengthRatio: complete && chars(human) > 0 ? chars(joined) / chars(human) : null,
			chrF: complete ? chrF(joined, human) : null,
			judge: verdict,
		};
		rows.push(...groupRows.map((row) => ({ ...row, ...scores })));

		// The side-by-side file quotes the whole group's fan translation and machine text, so a
		// group with a chapter that is not clean (blocked, or unchecked) gets none.
		if (!isSendable(store, raw)) continue;
		const first = store.getChapter("raw", raw.from);
		const label = raw.to > raw.from ? `raw ${raw.from}–${raw.to}` : `raw ${raw.from}`;
		const models = [...new Set(groupRows.map((r) => `${r.engine} · ${r.model} · ${r.status}`))];
		sideBySide.push({
			rawIndex: raw.from,
			content: [
				`# ${first?.title ?? "Chapter"} (${label})`,
				"## Human",
				human.trim() || "(no human version)",
				`## Machine (${models.join(", ")})`,
				machine.map((t) => t?.trim() || "(no text)").join("\n\n"),
			].join("\n\n"),
		});
	}

	// Cost: measured on the holdout, projected over what is left to translate.
	const totalCost = rows.reduce((sum, r) => sum + r.costUsd, 0);
	const totalChars = rows.reduce((sum, r) => sum + r.sourceChars, 0);
	const usage = translations.map((t) => t.usage);
	const cacheRead = usage.reduce((sum, u) => sum + u.cacheRead, 0);
	const promptTokens = usage.reduce(
		(sum, u) => sum + u.inputUncached + u.cacheRead + u.cacheWriteShort + u.cacheWriteLong,
		0,
	);
	const cacheShare = promptTokens > 0 ? cacheRead / promptTokens : null;
	const start = translateStart(alignment);
	const remaining = store
		.listChapters("raw", { from: start, to: Math.max(start, rawCount) })
		.filter((c) => store.currentTranslation(c.index, "translate") === null);
	const remainingChars = remaining.reduce((sum, c) => sum + c.charCount, 0);
	const projectedUsd = totalChars > 0 ? (totalCost / totalChars) * remainingChars : null;

	const reportPath = join(paths.evalDir, `report-${runId}.md`);
	const report = renderReport({
		runId,
		rows,
		unsentGroups,
		totalCost,
		totalChars,
		cacheShare,
		remainingCount: remaining.length,
		remainingChars,
		projectedUsd,
	});
	// Unstamped while it is written, stamped last: a report cut off halfway reads as stale.
	await clearEvalStamp(paths.evalDir, runId);
	// A report rewritten in place (a resumed eval) drops the side files of groups blocked since.
	const sideDir = join(paths.evalDir, String(runId));
	await rm(sideDir, { recursive: true, force: true });
	for (const { rawIndex, content } of sideBySide) {
		await writeFileAtomic(join(sideDir, chapterFileName(rawIndex, rawCount)), `${content}\n`);
	}
	await writeFileAtomic(reportPath, report);
	await writeEvalStamp(paths.evalDir, runId, { generation, chapters: savedChapters });
	return { reportPath, rows };
}

function renderReport(input: {
	runId: number;
	rows: EvalRow[];
	unsentGroups: ChapterRange[];
	totalCost: number;
	totalChars: number;
	cacheShare: number | null;
	remainingCount: number;
	remainingChars: number;
	projectedUsd: number | null;
}): string {
	const { rows } = input;
	const models = [...new Set(rows.map((r) => `${r.engine} · ${r.model}`))].join(", ") || "none";
	const perChapter = rows.length > 0 ? input.totalCost / rows.length : null;
	const per1k = input.totalChars > 0 ? (input.totalCost / input.totalChars) * 1000 : null;
	const judged = rows.some((r) => r.judge !== null);
	const scoreOf = (r: EvalRow) =>
		r.judge === null
			? "–"
			: r.judge.kind === "failed"
				? "failed"
				: `${r.judge.accuracy} / ${r.judge.fluency} / ${r.judge.styleMatch}`;

	const lines = [
		`# Eval report, run ${input.runId}`,
		"",
		`${rows.length} holdout chapters · ${models}`,
		"",
		"## Cost",
		"",
		"| | |",
		"|---|---|",
		`| Measured | ${usd(input.totalCost)} over ${rows.length} chapters |`,
		`| Per chapter | ${perChapter === null ? "–" : usd(perChapter)} |`,
		`| Per 1,000 source characters | ${per1k === null ? "–" : usd(per1k)} |`,
		`| Cache hit share | ${pct(input.cacheShare)} |`,
		`| Left to translate | ${input.remainingCount} chapters, ${input.remainingChars.toLocaleString("en-US")} source characters |`,
		`| Projected cost of the rest | ${input.projectedUsd === null ? "–" : usd(input.projectedUsd)} |`,
		"",
		"## Chapters",
		"",
		`| Raw | Status | QC flags | Locked glossary | Length vs human | chrF | Cost |${judged ? " Judge (acc / flu / style) |" : ""}`,
		`|---|---|---|---|---|---|---|${judged ? "---|" : ""}`,
		...rows.map(
			(r) =>
				`| ${r.rawIndex} | ${r.status} | ${r.findings.filter((f) => f.severity === "flag").length} | ${r.glossary.rendered}/${r.glossary.locked} (${pct(r.glossary.share)}) | ${num(r.lengthRatio)} | ${num(r.chrF, 3)} | ${usd(r.costUsd)} |${judged ? ` ${scoreOf(r)} |` : ""}`,
		),
	];
	const withFindings = rows.filter((r) => r.findings.length > 0);
	if (withFindings.length > 0) {
		lines.push("", "## QC findings");
		for (const r of withFindings) {
			lines.push("", `### Raw ${r.rawIndex}`, "");
			for (const f of r.findings) lines.push(`- ${f.severity}: ${describeFinding(f)}`);
		}
	}
	// The judge scores a whole group, so its verdict is listed once, under the group, by the
	// group's first row present (its first raw chapter may have no row).
	const firstOfGroup = rows.filter(
		(r, i) => rows.findIndex((o) => o.group.from === r.group.from) === i,
	);
	const withMistakes = firstOfGroup.filter(
		(r) => r.judge?.kind === "scored" && r.judge.mistranslations.length > 0,
	);
	if (withMistakes.length > 0) {
		lines.push("", "## Mistranslations (judge)");
		for (const r of withMistakes) {
			if (r.judge?.kind !== "scored") continue;
			const label = r.group.to > r.group.from ? `${r.group.from}–${r.group.to}` : r.group.from;
			lines.push("", `### Raw ${label}`, "");
			for (const m of r.judge.mistranslations) {
				lines.push(`- \`${m.source}\` → "${m.machine}": ${m.problem}`);
			}
		}
	}
	const judgeFailures = [
		...firstOfGroup.flatMap((r) =>
			r.judge?.kind === "failed" ? [{ group: r.group, error: r.judge.error }] : [],
		),
		...input.unsentGroups.map((group) => ({ group, error: NOT_SENT })),
	].sort((a, b) => a.group.from - b.group.from);
	if (judgeFailures.length > 0) {
		lines.push("", "## Judge failures", "");
		for (const { group, error } of judgeFailures) {
			const label = group.to > group.from ? `${group.from}–${group.to}` : group.from;
			lines.push(`- Raw ${label}: ${error}`);
		}
	}
	lines.push(
		"",
		"chrF and judge scores are rough. Use them to compare two configurations on the same chapters.",
		"",
	);
	return lines.join("\n");
}
