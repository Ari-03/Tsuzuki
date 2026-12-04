// Shared setup for the end-to-end tests: synthetic zh/ko/ja books written as
// fixture folders, a fake engine that answers every stage, and a way to run
// `tsuzuki` in-process and capture what it prints.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli/main.ts";
import type { SourceLang, Term } from "../../src/core/types.ts";
import type { EngineProvider, EngineRequest } from "../../src/engines/engine.ts";
import { createFakeEngine, type FakeEngine, type FakeReply } from "../../src/engines/fake.ts";
import {
	NOTES_SCHEMA,
	SAME_SCHEMA,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "../../src/knowledge/index.ts";

/** Human chapters in every test book. */
export const HUMAN = 10;
/** Raw chapters: the human ones plus three untranslated ones. */
export const RAW = 13;
/** Holdout passed to `learn`, so eval has chapters 9 and 10. */
export const HOLDOUT = 2;

type Book = {
	raw: (n: number) => string[];
	human: (n: number) => string[];
	title: (n: number) => string;
	terms: Term[];
};

const term = (source: string, rendering: string, type: Term["type"]): Term => ({
	source,
	rendering,
	type,
	gender: type === "character" ? "male" : "unknown",
	aliases: [],
});

/** Each language's book. Every chapter names both terms, so learn locks them. */
export const BOOKS: Record<SourceLang, Book> = {
	zh: {
		title: (n) => `第${n}章`,
		raw: (n) => [
			`第${n}天的清晨，王明独自走进青云宗的大门，看见远处的山峰被浓浓的云雾笼罩着。`,
			"他在石阶上停了很久，想起师父临走前说过的话，心里既害怕又充满了期待。",
			"“今天一定要突破。”王明低声说道，然后转身走向后山的竹林深处。",
		],
		human: (n) => [
			`On the morning of day ${n}, Wang Ming walked alone through the gate of the Azure Cloud Sect and saw the distant peaks wrapped in thick cloud and mist.`,
			"He stood on the stone steps for a long time, remembering what his master had said before leaving, afraid and full of hope at once.",
			'"Today I must break through," Wang Ming said quietly, then turned toward the depths of the bamboo grove behind the mountain.',
		],
		terms: [
			term("王明", "Wang Ming", "character"),
			term("青云宗", "Azure Cloud Sect", "organization"),
		],
	},
	ko: {
		title: (n) => `제${n}화`,
		raw: (n) => [
			`${n}일째 아침, 철수가 서울의 낡은 골목을 천천히 걸으며 오래된 친구의 얼굴을 떠올렸다.`,
			"바람은 차갑고 하늘은 흐렸지만 그의 마음속에는 이상하게도 따뜻한 기운이 남아 있었다.",
			"“오늘은 꼭 만나야 해.” 철수는 작게 중얼거리고 다시 발걸음을 옮겼다.",
		],
		human: (n) => [
			`On the morning of day ${n}, Cheolsu walked slowly through an old alley in Seoul, picturing the face of an old friend.`,
			"The wind was cold and the sky was grey, but strangely a warm feeling stayed in his heart.",
			'"I have to meet him today," Cheolsu muttered, and set off again.',
		],
		terms: [term("철수", "Cheolsu", "character"), term("서울", "Seoul", "place")],
	},
	ja: {
		title: (n) => `第${n}話`,
		raw: (n) => [
			`${n}日目の朝、アルバートは東京の外れにある深い森の奥へと静かに足を踏み入れた。`,
			"木々の間から差し込む光は弱く、遠くで鳥の鳴き声がかすかに聞こえていた。",
			"「今日こそ決着をつけよう」とアルバートは小さな声で言った。",
		],
		human: (n) => [
			`On the morning of day ${n}, Albert quietly stepped into the deep forest on the edge of Tokyo.`,
			"The light through the trees was weak, and far away birds could faintly be heard.",
			'"Today we settle this," Albert said in a small voice.',
		],
		terms: [term("アルバート", "Albert", "character"), term("東京", "Tokyo", "place")],
	},
};

/** The fake translation of raw chapter `n`: the human-style text, which passes QC. */
export function machineChapter(lang: SourceLang, n: number): string {
	return [`# Chapter ${n}`, ...BOOKS[lang].human(n)].join("\n\n");
}

/** Answers every kind of request the pipeline makes, by schema or purpose. */
export function reply(lang: SourceLang, request: EngineRequest): FakeReply {
	const book = BOOKS[lang];
	const json = (value: unknown): FakeReply => ({ kind: "ok", text: JSON.stringify(value) });
	if (request.json === TERMS_SCHEMA) return json({ terms: book.terms });
	if (request.json === STYLE_SCHEMA) return json({ styleGuide: "Plain past tense.", examples: [] });
	if (request.json === VOICES_SCHEMA) return json({ voices: [] });
	if (request.json === SAME_SCHEMA) return json({ same: true });
	if (request.json === NOTES_SCHEMA) {
		return json({
			summary: "The hero walks and thinks.",
			terms: book.terms,
			contentFlags: { sexualContent: "none", minorsInSexualContent: false },
		});
	}
	const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(request.body)?.[1] ?? 0);
	return { kind: "ok", text: machineChapter(lang, n) };
}

/** A fake engine for `lang` plus a provider that serves it as every engine. */
export function fakeEngines(
	lang: SourceLang,
	respond: (request: EngineRequest, call: number) => FakeReply = (request) => reply(lang, request),
): { fake: FakeEngine; engines: EngineProvider } {
	const fake = createFakeEngine({ respond });
	return { fake, engines: () => ({ kind: "ready", engine: fake }) };
}

/** A temp folder with fixture folders `raw/` and `human/` for `lang`, and the novel folder path. */
export async function makeFixtures(
	lang: SourceLang,
): Promise<{ root: string; novel: string; cleanup: () => void }> {
	const root = mkdtempSync(join(tmpdir(), `tsuzuki-e2e-${lang}-`));
	const book = BOOKS[lang];
	await mkdir(join(root, "raw"));
	await mkdir(join(root, "human"));
	for (let n = 1; n <= RAW; n++) {
		writeFileSync(join(root, "raw", `${n}.txt`), [book.title(n), ...book.raw(n)].join("\n\n"));
	}
	for (let n = 1; n <= HUMAN; n++) {
		writeFileSync(join(root, "human", `${n}.txt`), [`Chapter ${n}`, ...book.human(n)].join("\n\n"));
	}
	return {
		root,
		novel: join(root, "novel"),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

/**
 * Runs `tsuzuki` in-process and returns the exit code and output. Without a
 * TTY by default; with `isTty` the controls read keys from process.stdin.
 */
export async function tsuzuki(args: string[], engines?: EngineProvider, isTty = false) {
	let stdout = "";
	let stderr = "";
	const code = await main(args, {
		...(engines && { engines }),
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		isTty,
	});
	return { code, stdout, stderr };
}

/**
 * init, import, align, learn and prepass for `lang`, each expected to succeed.
 * `edit` may change the fixture folders before they are imported.
 */
export async function prepareNovel(
	lang: SourceLang,
	engines: EngineProvider,
	edit?: (root: string) => void,
) {
	const fixtures = await makeFixtures(lang);
	const { root, novel } = fixtures;
	edit?.(root);
	const steps = [
		["init", novel, "--lang", lang, "--title", `Test ${lang}`],
		["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
		["align", "-C", novel],
		["learn", "-C", novel, "--holdout", String(HOLDOUT)],
		["prepass", "-C", novel],
	];
	for (const args of steps) {
		const result = await tsuzuki(args, engines);
		if (result.code !== 0) {
			throw new Error(`tsuzuki ${args[0]} exited ${result.code}: ${result.stderr}${result.stdout}`);
		}
	}
	return fixtures;
}

/** `status --json` parsed. */
export async function statusJson(novel: string, engines?: EngineProvider) {
	const result = await tsuzuki(["status", "-C", novel, "--json"], engines);
	if (result.code !== 0) throw new Error(`status exited ${result.code}: ${result.stderr}`);
	const report: {
		chapters: { translate: { done: number; flagged: number; pending: number } };
		spend: { totalUsd: number };
		engines: { id: string; available: boolean; reason: string | null }[];
	} = JSON.parse(result.stdout);
	return report;
}
