// The learn stage: per-group term extraction through the run controller,
// then glossary, style guide, examples, voices and length ratio in `finish`
// (ARCHITECTURE section 4). The holdout never reaches the engine.

import { createHash } from "node:crypto";
import type { Job, Step } from "../core/run.ts";
import type { Store, Workspace } from "../core/store.ts";
import type {
	AlignmentGroup,
	Basis,
	ChapterRange,
	ExamplePassage,
	Glossary,
	GlossaryEntry,
	NovelConfig,
	Term,
	VoiceSheet,
} from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import type { Engine, EngineProvider, JsonSchema } from "../engines/engine.ts";
import { paragraphs } from "../text/index.ts";
import { mergeTerms } from "./glossary.ts";
import { contentCheck } from "./prepass.ts";
import {
	type ExampleReply,
	isStyleReply,
	isTerm,
	isTermsReply,
	isVoicesReply,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "./schemas.ts";
import { basisOf, sendableGlossary } from "./sendable.ts";
import {
	DEFAULT_LENGTH_RATIO,
	emptyGlossary,
	engineFor,
	estimateUsd,
	isPaired,
	isSendable,
	joinBasis,
	LANGUAGE,
	type Paired,
	rangeLabel,
	rangeText,
} from "./shared.ts";

const STYLE_SAMPLES = 6;
const MAX_EXAMPLES = 3;
const MIN_EXAMPLES = 2;
const FALLBACK_PARAGRAPHS = 3;
const VOICE_CHARACTERS = 12;
const VOICE_LINES = 5;
const VOICE_LINE_CHARS = 300;
const DIALOGUE = /["“”「」『』]/;

/**
 * First raw index of the last `holdout` groups that have both sides. Null
 * when `holdout` is 0 or no paired group would be left to learn from.
 */
export function holdoutStart(groups: AlignmentGroup[], holdout: number): number | null {
	const paired = groups.filter(isPaired);
	if (holdout <= 0 || paired.length <= holdout) return null;
	return paired[paired.length - holdout]?.raw.from ?? null;
}

/** Meta key holding the terms learned from the group that starts at `rawFrom`. */
export function termsKey(rawFrom: number): string {
	return `learn:terms:${rawFrom}`;
}

/**
 * Builds the learn step. Jobs are the paired groups wholly before the
 * holdout whose terms are not stored yet or that have a raw chapter without
 * notes, so a rerun resumes. A job first runs the content check on its
 * unchecked raw chapters, then makes the terms call only when the group is
 * sendable (section 10); otherwise it marks the group `blocked`. `finish`
 * merges the stored terms of the sendable groups into the glossary as
 * `sendableGlossary` gives it, makes one style-guide call and one voices
 * call on the translate model, saves `learned/` with the basis of each part,
 * and then records `meta.holdout_raw_from` (with no holdout, the raw chapter
 * after the last pair), so the meta always names the split the saved glossary
 * was built for. When that split changed, human-origin entries are rebuilt
 * from the current training groups instead of merged into, keeping manual and
 * prepass entries. Only sendable groups give terms, style or voice samples,
 * checked again right before those uses, and `skipped` counts the groups
 * left out so far (blocked, or never checked because their check failed).
 * Throws when an engine is unavailable or there is nothing to learn from;
 * `finish` throws when no training group is sendable.
 */
export function learnStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	options: { holdout: number },
): Step<Job> & { skipped: number } {
	const { store, config } = workspace;
	const cheap = engineFor(engines, config.cheap);
	const translate = engineFor(engines, config.translate);
	const paired = store.getAlignment().filter(isPaired);
	const start = holdoutStart(paired, options.holdout);
	if (paired.length === 0) throw new Error('No aligned chapter pairs. Run "tsuzuki align" first.');
	if (options.holdout > 0 && start === null) {
		throw new Error(
			`A holdout of ${options.holdout} leaves nothing to learn from: only ${paired.length} aligned pairs`,
		);
	}
	const training = start === null ? paired : paired.filter((g) => g.raw.to < start);
	const holdoutFrom = String(start ?? Math.max(...paired.map((g) => g.raw.to)) + 1);
	// Only sendable groups reach a model or the glossary; the length ratio, a number never
	// sent, still uses all of `training`. Rechecked right before every call, since a
	// concurrent translate or prepass may flag a chapter meanwhile; `blocked` collects every
	// group left out.
	const blocked = new Set<Paired>();
	const sendableNow = () => {
		const sendable = training.filter((g) => {
			const ok = isSendable(store, g.raw);
			if (!ok) blocked.add(g);
			return ok;
		});
		if (sendable.length === 0) throw new Error("Every aligned pair to learn from is blocked");
		return sendable;
	};
	const check = contentCheck(workspace, cheap, runId);
	const unchecked = (g: Paired) =>
		Array.from({ length: g.raw.to - g.raw.from + 1 }, (_, i) => g.raw.from + i).filter(
			(index) => store.getNotes(index) === null,
		);
	const hasTerms = (g: Paired) => store.getMeta(termsKey(g.raw.from)) !== null;

	const lang = config.book.sourceLang;
	const prefix = termsInstructions(LANGUAGE[lang]);
	const chars = {
		raw: new Map(store.listChapters("raw").map((c) => [c.index, c.charCount])),
		human: new Map(store.listChapters("human").map((c) => [c.index, c.charCount])),
	};
	const sumChars = (side: "raw" | "human", g: Paired) => {
		let total = 0;
		for (let i = g[side].from; i <= g[side].to; i++) total += chars[side].get(i) ?? 0;
		return total;
	};
	const lengthRatio = workspace.loadLearned()?.lengthRatio ?? DEFAULT_LENGTH_RATIO;

	const pending = new Map(
		training
			.filter((g) => !hasTerms(g) || unchecked(g).length > 0)
			.map((g) => [`learn:${g.raw.from}`, g]),
	);
	const jobs: Job[] = [...pending].map(([id, g]) => {
		const checks = unchecked(g).reduce(
			(sum, index) =>
				sum +
				estimateUsd(config.cheap.model, {
					prefixChars: check.prefixChars,
					sourceChars: chars.raw.get(index) ?? 0,
					lengthRatio,
				}),
			0,
		);
		const terms = hasTerms(g)
			? 0
			: estimateUsd(config.cheap.model, {
					prefixChars: prefix.length,
					sourceChars: sumChars("raw", g),
					englishChars: sumChars("human", g),
					lengthRatio,
				});
		return {
			id,
			label: `raw ${rangeLabel(g.raw)} = human ${rangeLabel(g.human)}`,
			estimateUsd: checks + terms,
		};
	});

	return {
		jobs,
		get skipped() {
			return blocked.size;
		},
		primeFirst: false,
		worker: async (job, signal) => {
			const group = pending.get(job.id);
			if (!group) throw new Error(`Unknown learn job ${job.id}`);
			const checkUsd = await check.checkRange(group.raw, signal);
			// Read after the checks: a chapter may be flagged, refused, or flagged meanwhile by a concurrent translate.
			if (!isSendable(store, group.raw)) {
				blocked.add(group);
				return { costUsd: checkUsd, mark: "blocked" };
			}
			if (hasTerms(group)) return { costUsd: checkUsd, mark: "done" };
			const result = await cheap.complete(
				requestFor(config.cheap, {
					purpose: "learn",
					prefix,
					body: [
						`Source chapters ${rangeLabel(group.raw)}:`,
						rangeText(store, "raw", group.raw),
						`Human translation, chapters ${rangeLabel(group.human)}:`,
						rangeText(store, "human", group.human),
					].join("\n\n"),
					json: TERMS_SCHEMA,
					maxOutputTokens: config.maxOutputTokens,
					cacheTtl: config.cacheTtl,
				}),
				signal,
			);
			store.addLedger([ledgerEntry(result, { runId, purpose: "learn", rawIndex: group.raw.from })]);
			const { terms } = parseJsonReply(result, isTermsReply);
			store.setMeta(termsKey(group.raw.from), JSON.stringify(terms));
			return { costUsd: checkUsd + result.costUsd, mark: "done" };
		},
		finish: async (signal) => {
			// Terms only of groups sendable now: stored terms outlive a split change and a flag.
			const observations = sendableNow().flatMap((g) =>
				storedTerms(store, g.raw.from).map((term) => ({
					term,
					rawIndex: g.raw.from,
					basis: [g.raw],
				})),
			);
			// Merged into what may be sent now, so an entry or alias of a chapter flagged since
			// neither takes in an observation nor is saved again. Human entries built for another
			// split may carry chapters now held out: rebuild them.
			const existing = sendableGlossary(
				store,
				workspace.loadLearned()?.glossary ?? emptyGlossary(lang),
			);
			const splitChanged = store.getMeta("holdout_raw_from") !== holdoutFrom;
			const glossary = mergeTerms(
				observations,
				splitChanged
					? { ...existing, entries: existing.entries.filter((e) => e.origin !== "human") }
					: existing,
				"human",
			);
			const call = callFor(translate, store, config, runId, signal);
			const style = await learnStyle(store, config, sendableNow(), call);
			// Read again right before the voices call: a chapter may have been flagged meanwhile.
			const characters = sendableGlossary(store, glossary);
			const voices = await learnVoices(store, config, sendableNow(), characters, call);
			workspace.saveLearned({
				glossary,
				...style,
				voices,
				lengthRatio: measureLengthRatio(training, sumChars),
			});
			store.setMeta("holdout_raw_from", holdoutFrom);
		},
	};
}

function storedTerms(store: Store, rawFrom: number): Term[] {
	const stored = store.getMeta(termsKey(rawFrom));
	if (stored === null) return [];
	const terms: unknown = JSON.parse(stored);
	if (!Array.isArray(terms) || !terms.every(isTerm)) {
		throw new Error(`Meta ${termsKey(rawFrom)} does not hold a list of terms`);
	}
	return terms;
}

type Call = <T>(
	prefix: string,
	body: string,
	json: JsonSchema,
	isValid: (value: unknown) => value is T,
) => Promise<T>;

// One structured call on the translate choice, booked in the ledger under purpose `learn`.
// The parsed reply is kept in meta under a hash of the full model choice (engine, model,
// effort, thinking) and prompt, so a resume skips it and a changed choice asks again.
function callFor(
	engine: Engine,
	store: Store,
	config: NovelConfig,
	runId: number,
	signal: AbortSignal,
): Call {
	return async (prefix, body, json, isValid) => {
		const { engine: id, model, effort, thinking } = config.translate;
		const hash = createHash("sha256").update(
			`${id}\n${model}\n${effort}\n${thinking}\n${prefix}\n${body}`,
		);
		const key = `learn:reply:${hash.digest("hex")}`;
		const saved = store.getMeta(key);
		if (saved !== null) {
			const value: unknown = JSON.parse(saved);
			if (isValid(value)) return value;
		}
		const result = await engine.complete(
			requestFor(config.translate, {
				purpose: "learn",
				prefix,
				body,
				json,
				maxOutputTokens: config.maxOutputTokens,
				cacheTtl: config.cacheTtl,
			}),
			signal,
		);
		store.addLedger([ledgerEntry(result, { runId, purpose: "learn", rawIndex: null })]);
		const reply = parseJsonReply(result, isValid);
		store.setMeta(key, JSON.stringify(reply));
		return reply;
	};
}

// `range` is every raw chapter of the sample's group, so an example from it records them all.
type Sample = { rawIndex: number; range: ChapterRange; raw: string; human: string };

/** Up to `count` items spread evenly over `items`, first and last included. */
function spread<T>(items: T[], count: number): T[] {
	if (items.length <= count) return items;
	return Array.from(
		{ length: count },
		(_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))],
	).filter((item) => item !== undefined);
}

async function learnStyle(
	store: Store,
	config: NovelConfig,
	training: Paired[],
	call: Call,
): Promise<{ styleGuide: string; styleBasis: Basis; examples: ExamplePassage[] }> {
	const oneToOne = training.filter((g) => g.raw.from === g.raw.to && g.human.from === g.human.to);
	const samples: Sample[] = spread(oneToOne.length > 0 ? oneToOne : training, STYLE_SAMPLES).map(
		(g) => ({
			rawIndex: g.raw.from,
			range: g.raw,
			raw: rangeText(store, "raw", g.raw),
			human: rangeText(store, "human", g.human),
		}),
	);
	const body = samples
		.map(
			(s) => `## Chapter ${s.rawIndex}\n\n### Source\n\n${s.raw}\n\n### Translation\n\n${s.human}`,
		)
		.join("\n\n");
	const instructions = styleInstructions(LANGUAGE[config.book.sourceLang]);
	const reply = await call(instructions, body, STYLE_SCHEMA, isStyleReply);
	return {
		styleGuide: reply.styleGuide.trim(),
		styleBasis: joinBasis(...samples.map((s) => [s.range])),
		examples: checkExamples(reply.examples, samples),
	};
}

/**
 * Keeps the proposed examples that are verbatim substrings of their sample
 * group (source and translation), up to 3, each with its group's raw range. Each failed one is replaced by
 * the opening paragraphs of a 1:1 pair, preferring its own chapter, and the
 * list is topped up to 2 the same way.
 */
function checkExamples(proposed: ExampleReply[], samples: Sample[]): ExamplePassage[] {
	const usedFallbacks = new Set<number>();
	const fallback = (rawIndex: number | null): ExamplePassage | null => {
		const sample =
			samples.find((s) => s.rawIndex === rawIndex && !usedFallbacks.has(s.rawIndex)) ??
			samples.find((s) => !usedFallbacks.has(s.rawIndex));
		if (!sample) return null;
		usedFallbacks.add(sample.rawIndex);
		return {
			rawIndex: sample.rawIndex,
			raw: sample.range,
			source: opening(sample.raw),
			translation: opening(sample.human),
		};
	};

	const examples: ExamplePassage[] = [];
	for (const example of proposed.slice(0, MAX_EXAMPLES)) {
		const source = example.source.trim();
		const translation = example.translation.trim();
		const sample = samples.find((s) => s.rawIndex === example.rawIndex);
		const verbatim =
			sample !== undefined &&
			source.length > 0 &&
			translation.length > 0 &&
			sample.raw.includes(source) &&
			sample.human.includes(translation);
		const passage = verbatim
			? { rawIndex: example.rawIndex, raw: sample.range, source, translation }
			: fallback(example.rawIndex);
		if (passage) examples.push(passage);
	}
	while (examples.length < MIN_EXAMPLES) {
		const passage = fallback(null);
		if (!passage) break;
		examples.push(passage);
	}
	return examples;
}

// The first paragraphs of a chapter, cut from the text itself so it stays a verbatim substring.
function opening(text: string): string {
	let end = 0;
	for (const paragraph of paragraphs(text).slice(0, FALLBACK_PARAGRAPHS)) {
		end = text.indexOf(paragraph, end) + paragraph.length;
	}
	return text.slice(0, end).trim();
}

async function learnVoices(
	store: Store,
	config: NovelConfig,
	training: Paired[],
	glossary: Glossary,
	call: Call,
): Promise<VoiceSheet[]> {
	const characters = glossary.entries
		.filter((e) => e.type === "character")
		.sort((a, b) => b.chapterCount - a.chapterCount || (a.source < b.source ? -1 : 1))
		.slice(0, VOICE_CHARACTERS);
	if (characters.length === 0) return [];
	const lines = sampleLines(store, training, characters);
	const body = characters
		.map((c) => {
			const sampled = (lines.get(c.source) ?? []).map(({ line }) => `- ${line}`).join("\n");
			return `## ${c.source} → ${c.rendering} (${c.gender})\n\n${sampled || "(no lines found)"}`;
		})
		.join("\n\n");
	const instructions = voicesInstructions(LANGUAGE[config.book.sourceLang]);
	const reply = await call(instructions, body, VOICES_SCHEMA, isVoicesReply);
	const bySource = new Map(characters.map((c) => [c.source, c]));
	// Every sheet may draw on every character and line of the call, so each records them all.
	const basis = joinBasis(
		...characters.map(basisOf),
		...[...lines.values()].flat().map(({ raw }) => [raw]),
	);
	const voices = new Map<string, VoiceSheet>();
	for (const voice of reply.voices) {
		const character = bySource.get(voice.source);
		if (!character || voices.has(voice.source) || voice.voice.trim().length === 0) continue;
		voices.set(voice.source, {
			source: voice.source,
			name: voice.name.trim() || character.rendering,
			voice: voice.voice.trim(),
			basis,
		});
	}
	return [...voices.values()];
}

// Paragraphs of the human training chapters that mention each character, dialogue first,
// spread over the book, each with the raw range of its group.
function sampleLines(
	store: Store,
	training: Paired[],
	characters: GlossaryEntry[],
): Map<string, { line: string; raw: ChapterRange }[]> {
	type Line = { line: string; raw: ChapterRange };
	const found = new Map(
		characters.map((c) => [c.source, { dialogue: [] as Line[], other: [] as Line[] }]),
	);
	for (const group of training) {
		for (const paragraph of paragraphs(rangeText(store, "human", group.human))) {
			for (const character of characters) {
				if (!paragraph.includes(character.rendering)) continue;
				const bucket = found.get(character.source);
				const line = { line: [...paragraph].slice(0, VOICE_LINE_CHARS).join(""), raw: group.raw };
				(DIALOGUE.test(paragraph) ? bucket?.dialogue : bucket?.other)?.push(line);
			}
		}
	}
	return new Map(
		[...found].map(([source, { dialogue, other }]) => [
			source,
			spread(dialogue.length > 0 ? dialogue : other, VOICE_LINES),
		]),
	);
}

// Median English chars per source char over 1:1 pairs, else over all pairs.
function measureLengthRatio(
	training: Paired[],
	sumChars: (side: "raw" | "human", g: Paired) => number,
): number {
	const oneToOne = training.filter((g) => g.raw.from === g.raw.to && g.human.from === g.human.to);
	const ratios = (oneToOne.length > 0 ? oneToOne : training)
		.filter((g) => sumChars("raw", g) > 0)
		.map((g) => sumChars("human", g) / sumChars("raw", g))
		.sort((a, b) => a - b);
	if (ratios.length === 0) return DEFAULT_LENGTH_RATIO;
	const mid = Math.floor(ratios.length / 2);
	const hi = ratios[mid] ?? DEFAULT_LENGTH_RATIO;
	const lo = ratios[ratios.length % 2 === 0 ? mid - 1 : mid] ?? hi;
	return (hi + lo) / 2;
}

function termsInstructions(language: string): string {
	return [
		`You read a chapter of a ${language} web novel next to its English fan translation.`,
		"List the names and special terms in the chapter: characters, places, organizations, skills, items and titles.",
		"For each term give `source` exactly as written in the source text, without grammatical particles or ruby readings;",
		"`rendering` exactly as the translator wrote it in English; its `type`; the character's `gender` when the text shows it, else `unknown`;",
		"and `aliases`: other source forms in this chapter that the translator rendered the same way.",
		"Leave out ordinary words that are not names or terms.",
	].join("\n");
}

function styleInstructions(language: string): string {
	return [
		`You study how a fan translator turns a ${language} web novel into English.`,
		"You get several chapters, each as the source and then the human translation.",
		"`styleGuide`: one page of markdown on how this translator works: tone and register, honorifics and forms of address,",
		"names and titles, sound effects, dialogue punctuation, paragraphing, and anything else a new translator must copy.",
		"`examples`: 2 or 3 short passages (one to three paragraphs) that show the style well. Copy `source` and `translation`",
		"character for character from the same chapter, and set `rawIndex` to that chapter's number.",
	].join("\n");
}

function voicesInstructions(language: string): string {
	return [
		`You describe how characters of a ${language} web novel speak in its English fan translation.`,
		"For each character you get the source name, the English name and lines from the translation.",
		"Return one entry per character: `source` exactly as given, `name` in English, and `voice`:",
		"two to four sentences on register, speech habits and how they address others.",
	].join("\n");
}
