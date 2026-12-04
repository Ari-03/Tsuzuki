// Synthetic zh/ko/ja books and fake-engine helpers for the translate tests.
// Not imported by production code.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import type {
	AlignmentGroup,
	Chapter,
	GlossaryEntry,
	Learned,
	NovelConfig,
	SourceLang,
} from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import type { FakeEngine } from "../engines/fake.ts";
import { initWorkspace } from "../store/index.ts";
import { paragraphs, stripRuby } from "../text/index.ts";
import { CHAPTER_HEADING } from "./prompt.ts";

/** Source paragraphs of chapter `i`, per language. Each names both glossary terms. */
const PARAGRAPHS: Record<SourceLang, (i: number) => string[]> = {
	zh: (i) => [
		`第${i}天的清晨，王明独自走进青云宗的大门，看见远处的山峰被浓浓的云雾笼罩着。`,
		"他在石阶上停了很久，想起师父临走前说过的话，心里既害怕又充满了期待。",
		"“今天一定要突破。”王明低声说道，然后转身走向后山的竹林深处。",
	],
	ko: (i) => [
		`${i}일째 아침, 철수가 서울의 낡은 골목을 천천히 걸으며 오래된 친구의 얼굴을 떠올렸다.`,
		"바람은 차갑고 하늘은 흐렸지만 그의 마음속에는 이상하게도 따뜻한 기운이 남아 있었다.",
		"“오늘은 꼭 만나야 해.” 철수는 작게 중얼거리고 다시 발걸음을 옮겼다.",
	],
	ja: (i) => [
		`${i}日目の朝、強敵[とも]はアルバートと共に深い森の奥へと静かに足を踏み入れた。`,
		"木々の間から差し込む光は弱く、遠くで鳥の鳴き声がかすかに聞こえていた。",
		"「今日こそ決着をつけよう」と強敵[とも]は小さな声で言った。",
	],
};

const TITLES: Record<SourceLang, (i: number) => string> = {
	zh: (i) => `第${i}章`,
	ko: (i) => `제${i}화`,
	ja: (i) => `第${i}話`,
};

/** Glossary terms per language: [core term, non-core term in every chapter, non-core term in none]. */
type TermRow = [source: string, rendering: string, reading: string];

export const TERMS: Record<SourceLang, [TermRow, TermRow, TermRow]> = {
	zh: [
		["王明", "Wang Ming", ""],
		["青云宗", "Azure Cloud Sect", ""],
		["李华", "Li Hua", ""],
	],
	ko: [
		["철수", "Cheolsu", ""],
		["서울", "Seoul", ""],
		["영희", "Younghee", ""],
	],
	ja: [
		["強敵", "Rival", "とも"],
		["アルバート", "Albert", ""],
		["ミナ", "Mina", ""],
	],
};

function entry(lang: SourceLang, index: number): GlossaryEntry {
	const [source, rendering, reading] = TERMS[lang][index] ?? ["?", "?", ""];
	return {
		source,
		rendering,
		type: "character",
		gender: "unknown",
		aliases: [],
		status: "locked",
		origin: "human",
		acceptedRenderings: [],
		reading: reading || null,
		allowShort: false,
		// The first term is seen most, so it is the one in a core glossary of size 1.
		chapterCount: 10 - index,
		firstSeen: 1,
		note: null,
	};
}

/** Raw chapter `i` of a synthetic book. */
export function rawChapter(lang: SourceLang, i: number): Chapter {
	return {
		side: "raw",
		index: i,
		title: TITLES[lang](i),
		text: PARAGRAPHS[lang](i).join("\n\n"),
		sourceRef: `raw/${i}.txt`,
		sha256: `raw-${lang}-${i}`,
	};
}

/** Human chapter `i`: a clean English rendering of raw chapter `i`. */
export function humanChapter(lang: SourceLang, i: number): Chapter {
	return {
		side: "human",
		index: i,
		title: `Chapter ${i}`,
		text: withoutTitle(cleanTranslation(lang, rawChapter(lang, i).text, `Chapter ${i}`)),
		sourceRef: `human/${i}.txt`,
		sha256: `human-${lang}-${i}`,
	};
}

/** What learn would have produced for a synthetic book. */
export function learnedFor(lang: SourceLang): Learned {
	return {
		glossary: { version: 1, sourceLang: lang, entries: [0, 1, 2].map((i) => entry(lang, i)) },
		styleGuide: "Keep honorifics out. Short sentences in action scenes.",
		examples: [
			{
				rawIndex: 1,
				source: PARAGRAPHS[lang](1)[0] ?? "",
				translation: "Example rendering.",
			},
		],
		voices: [
			{
				source: TERMS[lang][0][0],
				name: TERMS[lang][0][1],
				voice: "Terse and dry.",
			},
		],
		lengthRatio: 3,
	};
}

const LENGTH_RATIO = 3;
const FILLER = " and the story went on quietly";

/**
 * A translation that passes QC: one English paragraph per source paragraph at
 * the learned length ratio, with every locked rendering in the first one.
 */
export function cleanTranslation(lang: SourceLang, source: string, title: string): string {
	const renderings = TERMS[lang].slice(0, 2).map(([, rendering]) => rendering);
	const body = paragraphs(source).map((p, i) => {
		const target = [...stripRuby(p)].length * LENGTH_RATIO;
		let text = i === 0 ? `${renderings.join(" met ")} at dawn` : "Then";
		while (text.length < target) text += FILLER;
		return `${text.slice(0, target - 1)}.`;
	});
	return [`# ${title}`, ...body].join("\n\n");
}

const withoutTitle = (markdown: string) => markdown.replace(/^# [^\n]*\n\n/, "");

/** The chapter title and text a translate request carries, read back from its body. */
export function chapterInBody(body: string): { title: string; text: string } {
	const after = body.split(`${CHAPTER_HEADING}\n\n`)[1] ?? "";
	const chapter = after.split("\n\n## ")[0] ?? "";
	const [title = "", ...rest] = chapter.split("\n\n");
	return { title, text: rest.join("\n\n") };
}

/**
 * A temp workspace holding a synthetic book. `human` chapters are aligned 1:1
 * with raw 1..human unless `alignment` is given. Every raw chapter has
 * prepass notes, clean unless `blocked`, except those in `withoutNotes`. The
 * notes and `learnedFor` are stamped current.
 */
export function makeBook(
	lang: SourceLang,
	options: {
		raw: number;
		human: number;
		holdoutFrom?: number;
		config?: (config: NovelConfig) => NovelConfig;
		withoutNotes?: number[];
		/** Chapters whose first notes are flagged for minors, or record a refused check. */
		blocked?: Record<number, "minors" | "refused">;
		alignment?: AlignmentGroup[];
		/** Rewrites raw chapter texts before they are imported. */
		rawText?: (index: number, text: string) => string;
	},
): { ws: Workspace; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), `tsuzuki-translate-${lang}-`));
	const ws = initWorkspace(join(dir, "novel"), {
		title: "Test Book",
		author: null,
		sourceLang: lang,
	});
	if (options.config) ws.saveConfig(options.config(ws.config));
	const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
	ws.store.replaceChapters(
		"raw",
		range(options.raw).map((i) => {
			const chapter = rawChapter(lang, i);
			return { ...chapter, text: options.rawText?.(i, chapter.text) ?? chapter.text };
		}),
	);
	ws.store.replaceChapters(
		"human",
		range(options.human).map((i) => humanChapter(lang, i)),
	);
	ws.store.saveAlignment(
		options.alignment ??
			range(options.human).map(
				(i): AlignmentGroup => ({
					raw: { from: i, to: i },
					human: { from: i, to: i },
					confidence: 1,
					method: "auto",
				}),
			),
	);
	for (const i of range(options.raw)) {
		if (options.withoutNotes?.includes(i)) continue;
		ws.store.saveNotes({
			rawIndex: i,
			summary: `Summary of chapter ${i}.`,
			terms: [],
			contentFlags: {
				sexualContent: "none",
				minorsInSexualContent: options.blocked?.[i] === "minors",
				checkRefused: options.blocked?.[i] === "refused",
			},
			model: "claude-haiku-5-5",
			generation: ws.store.clearance(),
			promptHash: null,
		});
	}
	if (options.holdoutFrom !== undefined) ws.store.setHoldout(options.holdoutFrom);
	ws.saveLearned(learnedFor(lang), ws.store.clearance());
	return {
		ws,
		cleanup: () => {
			ws.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** An EngineProvider over fakes; ids without a fake are unavailable. */
export function providerOf(...fakes: FakeEngine[]): EngineProvider {
	return (id) => {
		const engine = fakes.find((f) => f.id === id);
		return engine ? { kind: "ready", engine } : { kind: "unavailable", id, reason: "no fake" };
	};
}
