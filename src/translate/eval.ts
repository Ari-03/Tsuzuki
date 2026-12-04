// The eval report (ARCHITECTURE section 11): cost, deterministic scores and
// optional judge scores for the holdout, published as one record with
// side-by-side copies to read (eval-stamp.ts).

import { createHash } from "node:crypto";
import { costUsd } from "../core/pricing.ts";
import type { SavedTranslation, Store, Workspace } from "../core/store.ts";
import {
	type Chapter,
	type ChapterRange,
	type ModelChoice,
	type QcFinding,
	type TranslationStatus,
	ZERO_USAGE,
} from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import { EngineError, type EngineProvider, type JsonSchema } from "../engines/engine.ts";
import { chapterFileName } from "../ingest/index.ts";
import { assertClearance, isSendable } from "../knowledge/index.ts";
import { chrF, matchGlossary, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, rangeOf } from "./chapters.ts";
import { type EvalFacts, publishEval, savedEvalChapter } from "./eval-stamp.ts";
import { describeFinding } from "./prompt.ts";
import { estimateTokens, type ProjectedRow, sameChoice, translateStep } from "./step.ts";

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
	/** True when part of `costUsd` was priced by estimate. */
	costIsEstimate: boolean;
	costPer1kChars: number | null;
	/** Null when the judge was not asked, or its group is sendable but lacks text. */
	judge: JudgeOutcome | null;
};

/**
 * Options of `writeEvalReport`. Only rows requested with `choice` are scored.
 * `judge` null skips the paid judge calls. `generation` is the eval step's
 * clearance generation: the report is built and published only while the
 * store's counter still equals it.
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

// Every settled verdict of a paid call, scored or not the verdict's shape, is kept in meta under
// this hash of its prompt, so a resumed eval or a rerun with the same prompt never pays for it
// again (U58). The key names the whole judge choice: another effort or thinking mode judges anew.
function judgeKey(choice: ModelChoice, body: string): string {
	const { engine, model, effort, thinking } = choice;
	return `eval-judge:${createHash("sha256").update(`${engine}\n${model}\n${effort}\n${thinking}\n${JUDGE_PREFIX}\n${body}`).digest("hex")}`;
}

// The verdict saved under `key`, or null when there is none to reuse. A scored one reads as
// scores, as older Tsuzuki saved it bare.
function savedVerdict(store: Store, key: string): JudgeOutcome | null {
	const saved = store.getMeta(key);
	const value: unknown = saved === null ? null : JSON.parse(saved);
	if (isJudgeScores(value)) return { ...value, kind: "scored" };
	return isRecord(value) && value.kind === "failed" && typeof value.error === "string"
		? { kind: "failed", error: value.error }
		: null;
}

// The translate projection in the report retries no refusal, so it asks no engine.
const NO_ENGINES: EngineProvider = (id) => ({ kind: "unavailable", id, reason: "only planning" });

// A rough guess at a judge reply's length in tokens, for the plan's estimate.
const JUDGE_OUTPUT_ESTIMATE = 1_500;

const chars = (text: string) => [...text.trim()].length;
const withoutTitle = (markdown: string) => markdown.replace(/^\s*#[^\n]*(?:\n|$)/, "");
const usd = (value: number, estimate: boolean) =>
	`${estimate ? "~" : ""}$${value.toFixed(value < 1 ? 4 : 2)}`;
const pct = (value: number | null) => (value === null ? "–" : `${Math.round(value * 100)}%`);
const num = (value: number | null, digits = 2) => (value === null ? "–" : value.toFixed(digits));

/** What the judge of an eval would be asked: how many paid calls, and their estimated cost. */
export type JudgePlan = {
	calls: number;
	estimateUsd: number;
	choice: ModelChoice;
	/**
	 * Held-out groups the judge could score (`eligible`), and those among them
	 * whose verdict is saved (`scored`), a reply that was not a verdict
	 * included, since it is never asked again. `calls` is their difference, so
	 * the dialog can tell "no group can be scored yet" from "all already scored".
	 */
	groups: { eligible: number; scored: number };
};

/**
 * A held-out aligned group, as the eval report and its judge plan see it:
 * its fan text, each raw chapter with its released eval row for the choice
 * (or null), and whether the judge can score it:
 * - `not-sendable`: a raw chapter is not clean, or the fan text is not released;
 * - `incomplete`: a raw chapter has no released text and none is coming;
 * - `fresh`: every chapter has text or is being translated, at least one is
 *   (planning only); `body` guesses the machine text at the fan text's length;
 * - `ready`: every chapter has released text; `body` is the judge's request.
 */
type JudgeGroup = {
	raw: ChapterRange;
	human: string;
	chapters: { chapter: Chapter; row: SavedTranslation | null; translating: boolean }[];
	state:
		| { kind: "not-sendable" }
		| { kind: "incomplete" }
		| { kind: "fresh"; body: string }
		| { kind: "ready"; body: string; machine: string };
};

/**
 * What the eval leaves for one raw chapter: its released row (or null), or
 * `translating` when the eval is about to translate it.
 */
type EvalRowOf = (rawIndex: number) => SavedTranslation | "translating" | null;

/**
 * The held-out groups in reading order. `planJudge` and `writeEvalReport`
 * both walk this, so the plan cannot count a group the report would skip.
 * `rowOf` says what each raw chapter has: the plan projects it from the
 * eval step, the report reads the released rows.
 */
function* judgeGroups(
	workspace: Workspace,
	choice: ModelChoice,
	rowOf: EvalRowOf,
): Generator<JudgeGroup> {
	const { store } = workspace;
	const holdout = new Set(holdoutRawIndexes(store));
	for (const { raw, human: humanRange } of store.getAlignment()) {
		if (!raw || !humanRange || !holdout.has(raw.from)) continue;
		const fan = rangeOf(humanRange.from, humanRange.to).map((i) =>
			store.releasedChapter("human", i),
		);
		const human = fan.map((c) => c?.text ?? "").join("\n\n");
		const chapters = rangeOf(raw.from, raw.to).flatMap((rawIndex) => {
			const chapter = store.getChapter("raw", rawIndex);
			if (!chapter) return [];
			const found = rowOf(rawIndex);
			const translating = found === "translating";
			const row = !translating && found && sameChoice(found.requested, choice) ? found : null;
			return [{ chapter, row, translating }];
		});
		const base = { raw, human, chapters };
		if (!isSendable(store, raw) || fan.some((c) => c === null)) {
			yield { ...base, state: { kind: "not-sendable" } };
			continue;
		}
		const texts = chapters.map(({ row, translating }) =>
			translating
				? null
				: row?.status === "done" || row?.status === "flagged"
					? withoutTitle(row.text).trim()
					: undefined,
		);
		const sourceText = chapters.map(({ chapter }) => chapter.text.trim()).join("\n\n");
		if (chapters.length !== raw.to - raw.from + 1 || texts.includes(undefined)) {
			yield { ...base, state: { kind: "incomplete" } };
		} else if (texts.includes(null)) {
			yield { ...base, state: { kind: "fresh", body: judgeBody(sourceText, human, human.trim()) } };
		} else {
			const machine = texts.join("\n\n");
			yield {
				...base,
				state: { kind: "ready", body: judgeBody(sourceText, human, machine), machine },
			};
		}
	}
}

/**
 * The judge calls `writeEvalReport` would make once the eval `step` has run,
 * without a call or a write: one per held-out group that is `fresh`, or
 * `ready` without a saved verdict, scored or failed (`judgeGroups`). Rows come from the step's
 * projection, so a stale row the run restamps counts as released, with its
 * text, and a job counts as being translated. A fresh group's machine
 * translation is guessed at the length of the fan translation.
 */
export function planJudge(
	workspace: Workspace,
	options: {
		choice: ModelChoice;
		judge: ModelChoice;
		step: { jobs: { rawIndex: number }[]; project: (rawIndex: number) => ProjectedRow };
	},
): JudgePlan {
	const { store } = workspace;
	const estimate = (body: string) =>
		costUsd(options.judge.model, {
			...ZERO_USAGE,
			inputUncached: estimateTokens(`${JUDGE_PREFIX}\n${body}`),
			output: JUDGE_OUTPUT_ESTIMATE,
		});
	const plan: JudgePlan = {
		calls: 0,
		estimateUsd: 0,
		choice: options.judge,
		groups: { eligible: 0, scored: 0 },
	};
	const { jobs, project } = options.step;
	const translating = new Set(jobs.map((job) => job.rawIndex));
	const rowOf: EvalRowOf = (rawIndex) => {
		if (translating.has(rawIndex)) return "translating";
		const { row, released } = project(rawIndex);
		return released ? row : null;
	};
	for (const { state } of judgeGroups(workspace, options.choice, rowOf)) {
		if (state.kind !== "fresh" && state.kind !== "ready") continue;
		plan.groups.eligible++;
		if (state.kind === "ready" && savedVerdict(store, judgeKey(options.judge, state.body))) {
			plan.groups.scored++;
			continue;
		}
		plan.calls++;
		plan.estimateUsd += estimate(state.body);
	}
	return plan;
}

/**
 * Scores the released eval translations of the holdout that were requested
 * with `options.choice` and publishes the report (`publishEval`): the record
 * `eval/report-<runId>.json`, then the copies `eval/report-<runId>.md` and one
 * `eval/<runId>/NNNN.md` per sendable aligned group (named by its first raw
 * chapter). A row that is not released is not in the report at all. With
 * `judge`, asks the judge model once about every `ready` group
 * (`judgeGroups`) whose verdict is not saved, records those calls in the
 * ledger as `eval-judge`, and saves each verdict, a reply that is not one as
 * `failed`, so no prompt is paid for twice. A group that is not sendable is never sent, with or
 * without text; its verdict is `failed` with the reason, and the report lists
 * it under "Judge failures" even when none of its chapters has an eval row.
 * The clearance is checked first, after every judge response and before
 * publishing (`assertClearance`): when it moved, nothing is published and the
 * error pauses the run.
 */
export async function writeEvalReport(
	workspace: Workspace,
	runId: number,
	options: EvalReportOptions,
): Promise<{ reportPath: string; rows: EvalRow[] }> {
	const { store } = workspace;
	const { generation, choice } = options;
	assertClearance(store, generation, choice.engine);
	const glossary = workspace.loadLearned()?.glossary ?? null;
	const rawCount = store.chapterCount("raw");
	const judge = options.judge;
	const judgeEngine = judge ? judge.engines(judge.choice.engine) : null;
	if (judgeEngine?.kind === "unavailable") {
		throw new Error(`Judge engine ${judgeEngine.id} is unavailable: ${judgeEngine.reason}`);
	}

	const rows: EvalRow[] = [];
	// Unsendable groups with no eval row at all, listed under the judge failures only.
	const unsentGroups: ChapterRange[] = [];
	const sideFiles: { name: string; content: string }[] = [];
	const translations: SavedTranslation[] = [];
	const released: EvalRowOf = (rawIndex) => store.releasedTranslation(rawIndex, "eval");
	for (const { raw, human, chapters, state } of judgeGroups(workspace, choice, released)) {
		const groupRows: EvalRow[] = [];
		for (const { chapter, row: translation } of chapters) {
			if (!translation) continue;
			translations.push(translation);
			const text =
				translation.status === "done" || translation.status === "flagged" ? translation.text : null;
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
				rawIndex: chapter.index,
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
				costIsEstimate: translation.costIsEstimate,
				costPer1kChars: sourceChars > 0 ? (translation.costUsd / sourceChars) * 1000 : null,
				judge: null,
			});
		}
		// A blocked or unchecked group (no text, or no row at all) still shows as not sent.
		const unsent = judge !== null && state.kind === "not-sendable";
		if (groupRows.length === 0) {
			if (unsent) unsentGroups.push(raw);
			continue;
		}

		let verdict: JudgeOutcome | null = null;
		if (unsent) {
			verdict = { kind: "failed", error: NOT_SENT };
		} else if (judge && judgeEngine?.kind === "ready" && state.kind === "ready") {
			const key = judgeKey(judge.choice, state.body);
			verdict = savedVerdict(store, key);
			if (verdict === null) {
				const result = await judgeEngine.engine.complete(
					requestFor(judge.choice, {
						purpose: "eval-judge",
						prefix: JUDGE_PREFIX,
						body: state.body,
						json: JUDGE_SCHEMA,
						maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS,
						cacheTtl: workspace.config.cacheTtl,
						generation,
						subjects: [raw],
					}),
					judge.signal,
				);
				store.addLedger([
					ledgerEntry(result, { runId, purpose: "eval-judge", rawIndex: raw.from }),
				]);
				// A refusal naming minors flagged the group: nothing built from it is published.
				assertClearance(store, generation, judge.choice.engine);
				try {
					verdict = { kind: "scored", ...parseJsonReply(result, isJudgeScores) };
				} catch (error) {
					if (!(error instanceof EngineError)) throw error;
					verdict = { kind: "failed", error: error.message };
				}
				store.setMeta(key, JSON.stringify(verdict));
			}
		}
		const machine = state.kind === "ready" ? state.machine : null;
		const scores = {
			lengthRatio: machine !== null && chars(human) > 0 ? chars(machine) / chars(human) : null,
			chrF: machine !== null ? chrF(machine, human) : null,
			judge: verdict,
		};
		rows.push(...groupRows.map((row) => ({ ...row, ...scores })));

		// The side-by-side file quotes the whole group's fan translation and machine text, so a
		// group whose fan text is not released, or with a chapter that is not clean, gets none.
		if (state.kind === "not-sendable") continue;
		const first = chapters[0]?.chapter;
		const label = raw.to > raw.from ? `raw ${raw.from}–${raw.to}` : `raw ${raw.from}`;
		const models = [...new Set(groupRows.map((r) => `${r.engine} · ${r.model} · ${r.status}`))];
		const texts = chapters.map(({ row }) =>
			row?.status === "done" || row?.status === "flagged"
				? row.text.trim() || "(no text)"
				: "(no text)",
		);
		sideFiles.push({
			name: chapterFileName(raw.from, rawCount),
			content: `${[
				`# ${first?.title ?? "Chapter"} (${label})`,
				"## Human",
				human.trim() || "(no human version)",
				`## Machine (${models.join(", ")})`,
				texts.join("\n\n"),
			].join("\n\n")}\n`,
		});
	}

	// Cost: measured on the holdout, projected over what a translate run would still send: the
	// translate step's own pending and restamp rules, so the report agrees with its plan.
	const totalCost = rows.reduce((sum, r) => sum + r.costUsd, 0);
	const totalChars = rows.reduce((sum, r) => sum + r.sourceChars, 0);
	const usage = translations.map((t) => t.usage);
	const cacheRead = usage.reduce((sum, u) => sum + u.cacheRead, 0);
	const promptTokens = usage.reduce(
		(sum, u) => sum + u.inputUncached + u.cacheRead + u.cacheWriteShort + u.cacheWriteLong,
		0,
	);
	const translate = translateStep(workspace, NO_ENGINES, runId, {
		purpose: "translate",
		range: null,
		limit: null,
		retryFlagged: false,
		choice: workspace.config.translate,
		planOnly: true,
	});
	const left = new Set([
		...translate.jobs.filter((job) => !job.local).map((job) => job.rawIndex),
		...translate.needsPrepass,
	]);
	const remaining = store.listChapters("raw").filter((c) => left.has(c.index));
	const remainingChars = remaining.reduce((sum, c) => sum + c.charCount, 0);
	const facts: EvalFacts = {
		chapters: rows.length,
		models: [...new Set(rows.map((r) => `${r.engine} · ${r.model}`))].join(", ") || null,
		measuredUsd: totalCost,
		perChapterUsd: rows.length > 0 ? totalCost / rows.length : null,
		per1kUsd: totalChars > 0 ? (totalCost / totalChars) * 1000 : null,
		cacheShare: promptTokens > 0 ? cacheRead / promptTokens : null,
		leftChapters: remaining.length,
		projectedUsd: totalChars > 0 ? (totalCost / totalChars) * remainingChars : null,
		hasEstimate: rows.some((r) => r.costIsEstimate),
	};
	const markdown = renderReport({ runId, rows, unsentGroups, facts, remainingChars });
	assertClearance(store, generation, choice.engine);
	const report = { generation, markdown, facts, chapters: translations.map(savedEvalChapter) };
	const reportPath = await publishEval(workspace, runId, report, sideFiles);
	return { reportPath, rows };
}

function renderReport(input: {
	runId: number;
	rows: EvalRow[];
	unsentGroups: ChapterRange[];
	facts: EvalFacts;
	remainingChars: number;
}): string {
	const { rows, facts } = input;
	// Amounts priced by estimate carry a `~`, as everywhere else.
	const cost = (value: number | null) => (value === null ? "–" : usd(value, facts.hasEstimate));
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
		`${facts.chapters} holdout chapters · ${facts.models ?? "none"}`,
		"",
		"## Cost",
		"",
		"| | |",
		"|---|---|",
		`| Measured | ${cost(facts.measuredUsd)} over ${facts.chapters} chapters |`,
		`| Per chapter | ${cost(facts.perChapterUsd)} |`,
		`| Per 1,000 source characters | ${cost(facts.per1kUsd)} |`,
		`| Cache hit share | ${pct(facts.cacheShare)} |`,
		`| Left to translate | ${facts.leftChapters} chapters, ${input.remainingChars.toLocaleString("en-US")} source characters |`,
		`| Projected cost of the rest | ${cost(facts.projectedUsd)} |`,
		"",
		"## Chapters",
		"",
		`| Raw | Status | QC flags | Locked glossary | Length vs human | chrF | Cost |${judged ? " Judge (acc / flu / style) |" : ""}`,
		`|---|---|---|---|---|---|---|${judged ? "---|" : ""}`,
		...rows.map(
			(r) =>
				`| ${r.rawIndex} | ${r.status} | ${r.findings.filter((f) => f.severity === "flag").length} | ${r.glossary.rendered}/${r.glossary.locked} (${pct(r.glossary.share)}) | ${num(r.lengthRatio)} | ${num(r.chrF, 3)} | ${usd(r.costUsd, r.costIsEstimate)} |${judged ? ` ${scoreOf(r)} |` : ""}`,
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
