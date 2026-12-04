// The learn stage: per-group term extraction through the run controller,
// then glossary, style guide, examples, voices and length ratio in `finish`
// (ARCHITECTURE section 4). The holdout never reaches the engine.

import type { Job, Step } from "../core/run.ts";
import type { Store, Workspace } from "../core/store.ts";
import type {
	AlignmentGroup,
	ChapterRange,
	ExamplePassage,
	Glossary,
	GlossaryEntry,
	NovelConfig,
	Term,
	VoiceSheet,
} from "../core/types.ts";
import type { EngineProvider, JsonSchema } from "../engines/engine.ts";
import { normalizeTerm, paragraphs } from "../text/index.ts";
import { cachedCall, cachedReply, currentLearned } from "./clearance.ts";
import { mergeTerms, type TermObservation } from "./glossary.ts";
import { contentCheck } from "./prepass.ts";
import {
	type ExampleReply,
	isStyleReply,
	isTermsReply,
	isVoicesReply,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "./schemas.ts";
import {
	DEFAULT_LENGTH_RATIO,
	emptyGlossary,
	engineFor,
	estimateUsd,
	isClean,
	isPaired,
	isSendable,
	LANGUAGE,
	type Paired,
	promptCostUsd,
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

/** Calls a learn run makes on one model, at most, and their estimated cost. */
export type ModelCalls = { calls: number; estimateUsd: number };

/**
 * Builds the learn step. Training is the paired groups wholly before the
 * holdout. Right after it records the holdout start (`holdoutFrom`: with no
 * holdout, the raw chapter after the last pair; a change raises the
 * generation; with `planOnly` nothing is recorded) it reads the clearance
 * generation, which stamps every request and the saved bundle. `calls` is
 * what the run would pay for on each model: on the cheap one, a content check
 * per unchecked raw chapter and a terms call per job that asks for terms; on
 * the translate one, the style call unless its reply is cached for groups
 * whose chapters are all checked already (a check still to run may drop a
 * group, and so change the prompt), and the voices call, priced at its
 * largest prompt, since its prompt depends on the terms the run learns.
 * Jobs are the training groups with a raw chapter without notes or whose
 * terms prompt has no cached reply, so a rerun resumes; a group a stored note
 * already blocks is a job only for its unchecked chapters, and its estimate
 * reserves budget for those checks alone. A job first runs the
 * content check on its unchecked raw chapters, then asks for terms (through
 * `cachedCall`) only when the group is sendable (section 10); otherwise it is
 * marked `blocked`. `finish` reads the sendable training groups once and
 * builds everything from them: their cached terms (none for a group whose
 * job failed, which stays a job for the next learn) merged into the current
 * bundle's glossary (or, when it is stale or missing, into its `manual`
 * entries alone, and `rebuilt` gives why), one style-guide call and one voices
 * call on the translate model, and the length ratio. `skipped` counts the
 * training groups not sendable (blocked, or unchecked because their check
 * failed). Throws when an engine is unavailable or there is nothing to learn
 * from; `finish` throws when no training group is sendable.
 */
export function learnStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	options: { holdout: number; planOnly?: boolean },
): Step<Job> & {
	skipped: number;
	rebuilt: string | null;
	holdoutFrom: number;
	calls: { cheap: ModelCalls; translate: ModelCalls };
} {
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
	const holdoutFrom = start ?? Math.max(...paired.map((g) => g.raw.to)) + 1;
	if (options.planOnly !== true) store.setHoldout(holdoutFrom);
	const generation = store.clearance();
	const check = contentCheck(workspace, cheap, runId, generation);
	const unchecked = (g: Paired) =>
		Array.from({ length: g.raw.to - g.raw.from + 1 }, (_, i) => g.raw.from + i).filter(
			(index) => store.getNotes(index) === null,
		);

	const lang = config.book.sourceLang;
	const prefix = termsInstructions(LANGUAGE[lang]);
	const termsPrompt = (g: Paired) => ({
		choice: config.cheap,
		prefix,
		body: [
			`Source chapters ${rangeLabel(g.raw)}:`,
			rangeText(store, "raw", g.raw),
			`Human translation, chapters ${rangeLabel(g.human)}:`,
			rangeText(store, "human", g.human),
		].join("\n\n"),
		isValid: isTermsReply,
	});
	const termsOf = (g: Paired, signal: AbortSignal) =>
		cachedCall(
			workspace,
			{
				...termsPrompt(g),
				engine: cheap,
				runId,
				rawIndex: g.raw.from,
				generation,
				json: TERMS_SCHEMA,
				subjects: [g.raw],
			},
			signal,
		);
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

	// A group a stored note already blocks never asks for terms: its job only checks what is
	// unchecked, and it has no job when nothing is.
	const pending = new Map(
		training
			.map((g) => ({
				g,
				asksTerms:
					cachedReply(store, termsPrompt(g)) === null &&
					store.listNotes(g.raw).every((notes) => isClean(notes)),
			}))
			.filter(({ g, asksTerms }) => asksTerms || unchecked(g).length > 0)
			.map(({ g, asksTerms }) => [`learn:${g.raw.from}`, { g, asksTerms }]),
	);
	const jobs: Job[] = [...pending].map(([id, { g, asksTerms }]) => {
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
		const terms = asksTerms
			? estimateUsd(config.cheap.model, {
					prefixChars: prefix.length,
					sourceChars: sumChars("raw", g),
					englishChars: sumChars("human", g),
					lengthRatio,
				})
			: 0;
		return {
			id,
			label: `raw ${rangeLabel(g.raw)} = human ${rangeLabel(g.human)}`,
			estimateUsd: checks + terms,
		};
	});
	// The style prompt as `finish` builds it, from the training groups no stored note blocks.
	const styleGroups = training.filter((g) =>
		store.listNotes(g.raw).every((notes) => isClean(notes)),
	);
	const style = stylePrompt(store, config, styleGroups);
	const voiceChars = VOICE_CHARACTERS * (VOICE_LINES * (VOICE_LINE_CHARS + 3) + 80);
	// A cached reply is free only when no content check still to run can drop one of its groups,
	// which would change the prompt; otherwise the call counts, so `calls` stays an upper bound (U71).
	const styleCached =
		styleGroups.every((g) => unchecked(g).length === 0) &&
		cachedReply(store, { ...style, choice: config.translate }) !== null;
	const finishCost = (prefixChars: number, bodyChars: number) =>
		promptCostUsd(config.translate.model, prefixChars + bodyChars, config.maxOutputTokens);
	const calls = {
		cheap: {
			calls: [...pending.values()].reduce(
				(sum, { g, asksTerms }) => sum + unchecked(g).length + (asksTerms ? 1 : 0),
				0,
			),
			estimateUsd: jobs.reduce((sum, job) => sum + job.estimateUsd, 0),
		},
		translate: {
			calls: styleCached ? 1 : 2,
			estimateUsd:
				(styleCached ? 0 : finishCost(style.prefix.length, style.body.length)) +
				finishCost(voicesInstructions(LANGUAGE[lang]).length, voiceChars),
		},
	};
	let rebuilt: string | null = null;

	return {
		jobs,
		holdoutFrom,
		calls,
		get skipped() {
			return training.filter((g) => !isSendable(store, g.raw)).length;
		},
		get rebuilt() {
			return rebuilt;
		},
		primeFirst: false,
		worker: async (job, signal) => {
			const group = pending.get(job.id)?.g;
			if (!group) throw new Error(`Unknown learn job ${job.id}`);
			const checked = await check.checkRange(group.raw, signal);
			if (!isSendable(store, group.raw)) return { ...checked, mark: "blocked" };
			try {
				const terms = await termsOf(group, signal);
				return {
					costUsd: checked.costUsd + terms.costUsd,
					costIsEstimate: checked.costIsEstimate || terms.costIsEstimate,
					mark: "done",
				};
			} catch (error) {
				// A minors refusal flagged the group; the ledger already holds the call.
				if (!isSendable(store, group.raw)) return { ...checked, mark: "blocked" };
				throw error;
			}
		},
		finish: async (signal) => {
			const sendable = training.filter((g) => isSendable(store, g.raw));
			if (sendable.length === 0) throw new Error("Every aligned pair to learn from is blocked");
			// Cached replies only: a group whose terms job failed adds none, and the next learn asks again.
			const observations: TermObservation[] = sendable.flatMap((g) =>
				(cachedReply(store, termsPrompt(g))?.terms ?? []).map((term) => ({
					term,
					rawIndex: g.raw.from,
				})),
			);
			const current = currentLearned(workspace, generation);
			const saved = current ? null : workspace.loadLearned();
			if (saved) rebuilt = store.clearanceReason() ?? "it was out of date";
			const base = current?.glossary ?? {
				...emptyGlossary(lang),
				entries: saved?.glossary.entries.filter((e) => e.origin === "manual") ?? [],
			};
			const glossary = mergeTerms(observations, base, "human");
			const call: Call = async (prefix, body, json, isValid, subjects) => {
				const request = { choice: config.translate, engine: translate, runId, rawIndex: null };
				const parts = { ...request, generation, prefix, body, json, isValid, subjects };
				return (await cachedCall(workspace, parts, signal)).reply;
			};
			const style = await learnStyle(store, config, sendable, call);
			const voices = await learnVoices(store, config, sendable, observations, glossary, call);
			workspace.saveLearned(
				{ glossary, ...style, voices, lengthRatio: measureLengthRatio(sendable, sumChars) },
				generation,
			);
		},
	};
}

// One structured call on the translate choice, answered from the reply cache when it can be.
// `subjects` are the raw ranges of the groups the body was built from (`EngineRequest.subjects`).
type Call = <T>(
	prefix: string,
	body: string,
	json: JsonSchema,
	isValid: (value: unknown) => value is T,
	subjects: ChapterRange[],
) => Promise<T>;

type Sample = { rawIndex: number; raw: string; human: string };

/** Up to `count` items spread evenly over `items`, first and last included. */
function spread<T>(items: T[], count: number): T[] {
	if (items.length <= count) return items;
	return Array.from(
		{ length: count },
		(_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))],
	).filter((item) => item !== undefined);
}

// The style call's prompt: sampled 1:1 pairs (else any pairs), source then translation.
function stylePrompt(store: Store, config: NovelConfig, training: Paired[]) {
	const oneToOne = training.filter((g) => g.raw.from === g.raw.to && g.human.from === g.human.to);
	const sampled = spread(oneToOne.length > 0 ? oneToOne : training, STYLE_SAMPLES);
	const samples: Sample[] = sampled.map((g) => ({
		rawIndex: g.raw.from,
		raw: rangeText(store, "raw", g.raw),
		human: rangeText(store, "human", g.human),
	}));
	const body = samples
		.map(
			(s) => `## Chapter ${s.rawIndex}\n\n### Source\n\n${s.raw}\n\n### Translation\n\n${s.human}`,
		)
		.join("\n\n");
	const prefix = styleInstructions(LANGUAGE[config.book.sourceLang]);
	return { prefix, body, isValid: isStyleReply, samples, subjects: sampled.map((g) => g.raw) };
}

async function learnStyle(
	store: Store,
	config: NovelConfig,
	training: Paired[],
	call: Call,
): Promise<{ styleGuide: string; examples: ExamplePassage[] }> {
	const { prefix, body, samples, subjects } = stylePrompt(store, config, training);
	const reply = await call(prefix, body, STYLE_SCHEMA, isStyleReply, subjects);
	return {
		styleGuide: reply.styleGuide.trim(),
		examples: checkExamples(reply.examples, samples),
	};
}

/**
 * Keeps the proposed examples that are verbatim substrings of their sample
 * group (source and translation), up to 3. Each failed one is replaced by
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
			? { rawIndex: example.rawIndex, source, translation }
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

// One voices call for the most seen characters among the human and manual entries, so the
// prompt (and its cached reply) changes only with what learn or the owner wrote. Its subjects
// are the groups whose human text supplied a line, and the groups whose terms (`observations`)
// gave a listed character's name: an observation whose form is the entry's source or an alias,
// or whose rendering is the entry's. A manual entry no group observed is the owner's text.
async function learnVoices(
	store: Store,
	config: NovelConfig,
	training: Paired[],
	observations: TermObservation[],
	glossary: Glossary,
	call: Call,
): Promise<VoiceSheet[]> {
	const characters = glossary.entries
		.filter((e) => e.type === "character" && e.origin !== "prepass")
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
	const lang = config.book.sourceLang;
	const names = (term: Term) =>
		characters.some(
			(c) =>
				c.rendering === term.rendering.trim() ||
				[c.source, ...c.aliases].includes(normalizeTerm(term.source, lang)),
		);
	const named = new Set(observations.filter((o) => names(o.term)).map((o) => o.rawIndex));
	const subjects = new Set([
		...[...lines.values()].flat().map(({ group }) => group),
		...training.filter((g) => named.has(g.raw.from)),
	]);
	const reply = await call(
		instructions,
		body,
		VOICES_SCHEMA,
		isVoicesReply,
		[...subjects].map((g) => g.raw),
	);
	const bySource = new Map(characters.map((c) => [c.source, c]));
	const voices = new Map<string, VoiceSheet>();
	for (const voice of reply.voices) {
		const character = bySource.get(voice.source);
		if (!character || voices.has(voice.source) || voice.voice.trim().length === 0) continue;
		voices.set(voice.source, {
			source: voice.source,
			name: voice.name.trim() || character.rendering,
			voice: voice.voice.trim(),
		});
	}
	return [...voices.values()];
}

// A sampled paragraph and the group it came from.
type Line = { line: string; group: Paired };

// Paragraphs of the human training chapters that mention each character, dialogue first,
// spread over the book.
function sampleLines(
	store: Store,
	training: Paired[],
	characters: GlossaryEntry[],
): Map<string, Line[]> {
	const found = new Map(
		characters.map((c) => [c.source, { dialogue: [] as Line[], other: [] as Line[] }]),
	);
	for (const group of training) {
		for (const paragraph of paragraphs(rangeText(store, "human", group.human))) {
			for (const character of characters) {
				if (!paragraph.includes(character.rendering)) continue;
				const bucket = found.get(character.source);
				const line = [...paragraph].slice(0, VOICE_LINE_CHARS).join("");
				(DIALOGUE.test(paragraph) ? bucket?.dialogue : bucket?.other)?.push({ line, group });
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
