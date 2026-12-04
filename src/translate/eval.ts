// The eval report (ARCHITECTURE section 11): cost, deterministic scores and
// optional judge scores for the holdout, plus side-by-side files to read.

import { join } from "node:path";
import { writeFileAtomic } from "../core/fs.ts";
import type { Workspace } from "../core/store.ts";
import type { ModelChoice, QcFinding, Translation, TranslationStatus } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import { EngineError, type EngineProvider, type JsonSchema } from "../engines/engine.ts";
import { chapterFileName } from "../ingest/index.ts";
import { chrF, matchGlossary, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, humanGroupOf, rangeOf, translateStart } from "./chapters.ts";
import { describeFinding } from "./prompt.ts";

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

/** One holdout chapter in the eval report. Text-based scores are null without text. */
export type EvalRow = {
	rawIndex: number;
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
	/** Null when the judge was not asked. */
	judge: JudgeOutcome | null;
};

/** Options of `writeEvalReport`. `judge` null skips the paid judge calls. */
export type EvalReportOptions = {
	judge: { engines: EngineProvider; choice: ModelChoice; signal: AbortSignal } | null;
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
 * Scores the current eval translations of the holdout and writes
 * `eval/report-<runId>.md` and `eval/<runId>/NNNN.md`. With `judge`, asks the
 * judge model about every chapter that has text and a human counterpart, and
 * records those calls in the ledger as `eval-judge`.
 */
export async function writeEvalReport(
	workspace: Workspace,
	runId: number,
	options: EvalReportOptions,
): Promise<{ reportPath: string; rows: EvalRow[] }> {
	const { store, config, paths } = workspace;
	const glossary = workspace.loadLearned()?.glossary ?? null;
	const alignment = store.getAlignment();
	const rawCount = store.chapterCount("raw");
	const humanText = (rawIndex: number) => {
		const group = humanGroupOf(alignment, rawIndex);
		if (!group) return null;
		return rangeOf(group.from, group.to)
			.map((i) => store.getChapter("human", i)?.text ?? "")
			.join("\n\n");
	};
	const judge = options.judge;
	const judgeEngine = judge ? judge.engines(judge.choice.engine) : null;
	if (judgeEngine?.kind === "unavailable") {
		throw new Error(`Judge engine ${judgeEngine.id} is unavailable: ${judgeEngine.reason}`);
	}

	const rows: EvalRow[] = [];
	const sideBySide: { rawIndex: number; content: string }[] = [];
	const translations: Translation[] = [];
	for (const rawIndex of holdoutRawIndexes(store)) {
		const translation = store.currentTranslation(rawIndex, "eval");
		const chapter = store.getChapter("raw", rawIndex);
		if (!translation || !chapter) continue;
		translations.push(translation);
		const text =
			translation.status === "done" || translation.status === "flagged" ? translation.text : null;
		const findings =
			translation.status === "done" || translation.status === "flagged" ? translation.findings : [];
		const human = humanText(rawIndex);
		const sourceChars = chars(stripRuby(chapter.text));

		const locked = glossary
			? matchGlossary(chapter.text, glossary).filter((m) => m.entry.status === "locked").length
			: 0;
		const missing = findings.filter(
			(f) => f.check === "glossary-missing" && f.severity === "flag",
		).length;
		const rendered = text === null ? 0 : Math.max(0, locked - missing);

		let verdict: JudgeOutcome | null = null;
		if (judge && judgeEngine?.kind === "ready" && text !== null && human !== null) {
			const result = await judgeEngine.engine.complete(
				requestFor(judge.choice, {
					purpose: "eval-judge",
					prefix: JUDGE_PREFIX,
					body: `## Source\n\n${chapter.text.trim()}\n\n## Human translation\n\n${human.trim()}\n\n## Machine translation\n\n${text.trim()}\n`,
					json: JUDGE_SCHEMA,
					maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS,
					cacheTtl: config.cacheTtl,
				}),
				judge.signal,
			);
			store.addLedger([ledgerEntry(result, { runId, purpose: "eval-judge", rawIndex })]);
			try {
				verdict = { kind: "scored", ...parseJsonReply(result, isJudgeScores) };
			} catch (error) {
				if (!(error instanceof EngineError)) throw error;
				verdict = { kind: "failed", error: error.message };
			}
		}

		rows.push({
			rawIndex,
			title: chapter.title,
			status: translation.status,
			engine: translation.engine,
			model: translation.model,
			findings,
			glossary: { locked, rendered, share: text !== null && locked > 0 ? rendered / locked : null },
			lengthRatio:
				text !== null && human !== null && chars(human) > 0
					? chars(withoutTitle(text)) / chars(human)
					: null,
			chrF: text !== null && human !== null ? chrF(withoutTitle(text), human) : null,
			sourceChars,
			costUsd: translation.costUsd,
			costPer1kChars: sourceChars > 0 ? (translation.costUsd / sourceChars) * 1000 : null,
			judge: verdict,
		});
		sideBySide.push({
			rawIndex,
			content: [
				`# ${chapter.title} (raw ${rawIndex})`,
				"## Human",
				human?.trim() || "(no human version)",
				`## Machine (${translation.engine} · ${translation.model} · ${translation.status})`,
				text?.trim() || "(no text)",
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
	const withMistakes = rows.filter(
		(r) => r.judge?.kind === "scored" && r.judge.mistranslations.length > 0,
	);
	if (withMistakes.length > 0) {
		lines.push("", "## Mistranslations (judge)");
		for (const r of withMistakes) {
			if (r.judge?.kind !== "scored") continue;
			lines.push("", `### Raw ${r.rawIndex}`, "");
			for (const m of r.judge.mistranslations) {
				lines.push(`- \`${m.source}\` → "${m.machine}": ${m.problem}`);
			}
		}
	}
	lines.push(
		"",
		"chrF and judge scores are rough. Use them to compare two configurations on the same chapters.",
		"",
	);
	return lines.join("\n");
}
