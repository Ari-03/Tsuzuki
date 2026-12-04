// The eval report (ARCHITECTURE section 11): cost, deterministic scores and
// optional judge scores for the holdout, plus side-by-side files to read.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { writeFileAtomic } from "../core/fs.ts";
import type { Workspace } from "../core/store.ts";
import type {
	ChapterRange,
	ModelChoice,
	QcFinding,
	Translation,
	TranslationStatus,
} from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import { EngineError, type EngineProvider, type JsonSchema } from "../engines/engine.ts";
import { chapterFileName } from "../ingest/index.ts";
import { isSendable } from "../knowledge/index.ts";
import { chrF, matchGlossary, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, rangeOf, translateStart } from "./chapters.ts";
import { describeFinding } from "./prompt.ts";
import { sameChoice } from "./step.ts";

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

const chars = (text: string) => [...text.trim()].length;
const withoutTitle = (markdown: string) => markdown.replace(/^\s*#[^\n]*(?:\n|$)/, "");
const usd = (value: number) => `$${value.toFixed(value < 1 ? 4 : 2)}`;
const pct = (value: number | null) => (value === null ? "–" : `${Math.round(value * 100)}%`);
const num = (value: number | null, digits = 2) => (value === null ? "–" : value.toFixed(digits));

/**
 * Scores the current eval translations of the holdout that were requested
 * with `options.choice`, and writes `eval/report-<runId>.md` and one
 * `eval/<runId>/NNNN.md` per aligned group (named by its first raw chapter).
 * With `judge`, asks the judge model once about every group whose raw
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
			const body = `## Source\n\n${sourceText}\n\n## Human translation\n\n${human.trim()}\n\n## Machine translation\n\n${joined}\n`;
			// A parsed verdict is kept in meta, so an eval resumed after a budget pause skips it.
			// The key names the whole judge choice: another effort or thinking mode judges anew.
			const { engine, model, effort, thinking } = judge.choice;
			const key = `eval-judge:${createHash("sha256").update(`${engine}\n${model}\n${effort}\n${thinking}\n${JUDGE_PREFIX}\n${body}`).digest("hex")}`;
			const saved = store.getMeta(key);
			const savedScores: unknown = saved === null ? null : JSON.parse(saved);
			if (isJudgeScores(savedScores)) {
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
	for (const { rawIndex, content } of sideBySide) {
		await writeFileAtomic(
			join(paths.evalDir, String(runId), chapterFileName(rawIndex, rawCount)),
			`${content}\n`,
		);
	}
	await writeFileAtomic(reportPath, report);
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
