// Test helpers for the knowledge stages: tiny synthetic zh/ko/ja books in a
// temp workspace, a fake engine behind an EngineProvider, and a way to run a
// Step without the run controller. Used only by *.test.ts files.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Step } from "../core/run.ts";
import type { Store, Workspace } from "../core/store.ts";
import type { AlignmentGroup, Chapter, Side, SourceLang, Term } from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { createFakeEngine, type FakeEngineOptions } from "../engines/fake.ts";
import { clearanceGate } from "../engines/gate.ts";
import { initWorkspace } from "../store/index.ts";

/** A temp workspace and a cleanup function. */
export function tempWorkspace(sourceLang: SourceLang): {
	workspace: Workspace;
	cleanup: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-knowledge-"));
	const workspace = initWorkspace(join(dir, "novel"), { title: "Test", author: null, sourceLang });
	return {
		workspace,
		cleanup: () => {
			workspace.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** A chapter with paragraphs joined by blank lines, hashed like an import. */
export function chapter(side: Side, index: number, title: string, paras: string[]): Chapter {
	const text = paras.join("\n\n");
	return {
		side,
		index,
		title,
		text,
		sourceRef: `${side}-${index}`,
		sha256: createHash("sha256").update(text).digest("hex"),
	};
}

type Language = {
	raw: (n: number) => string[];
	human: (n: number) => string[];
	/** What the fake returns as learned terms for every chapter. */
	terms: Term[];
};

const character = (source: string, rendering: string, gender: Term["gender"]): Term => ({
	source,
	rendering,
	type: "character",
	gender,
	aliases: [],
});
const place = (source: string, rendering: string): Term => ({
	source,
	rendering,
	type: "place",
	gender: "unknown",
	aliases: [],
});

// The first paragraph of every chapter is unique, so tests can tell chapters apart.
export const LANGUAGES: Record<SourceLang, Language> = {
	zh: {
		raw: (n) => [
			`王明走进青云宗的大门。这是第${n}天。`,
			"“我一定会变强，”王明说。",
			"师父看着王明，没有说话。",
		],
		human: (n) => [
			`Wang Ming walked through the gate of the Azure Cloud Sect. It was day ${n}.`,
			'"I will become strong," Wang Ming said.',
			"The master looked at Wang Ming and said nothing.",
		],
		terms: [character("王明", "Wang Ming", "male"), place("青云宗", "Azure Cloud Sect")],
	},
	ko: {
		raw: (n) => [
			`철수가 서울에 도착했다. 제${n}일이었다.`,
			'"나는 강해질 거야," 철수는 말했다.',
			"영희는 철수를 바라보았다.",
		],
		human: (n) => [
			`Cheolsu arrived in Seoul. It was day ${n}.`,
			'"I will get stronger," Cheolsu said.',
			"Younghee looked at Cheolsu.",
		],
		terms: [character("철수가", "Cheolsu", "male"), place("서울", "Seoul")],
	},
	ja: {
		raw: (n) => [
			`田中は強敵[とも]と東京に着いた。第${n}日だった。`,
			"「俺は強くなる」とアルバートは言った。",
			"田中は黙っていた。",
		],
		human: (n) => [
			`Tanaka arrived in Tokyo with his rival. It was day ${n}.`,
			'"I will get stronger," Albert said.',
			"Tanaka stayed silent.",
		],
		terms: [character("アルバート", "Albert", "male"), place("東京", "Tokyo")],
	},
};

/**
 * Imports a 1:1 book of `count` chapters on both sides (plus `extraRaw`
 * untranslated raw chapters) and saves a 1:1 alignment.
 */
export function oneToOneBook(workspace: Workspace, count: number, extraRaw = 0): void {
	const lang = LANGUAGES[workspace.config.book.sourceLang];
	const raw = Array.from({ length: count + extraRaw }, (_, i) =>
		chapter("raw", i + 1, `第${i + 1}章`, lang.raw(i + 1)),
	);
	const human = Array.from({ length: count }, (_, i) =>
		chapter("human", i + 1, `Chapter ${i + 1}`, lang.human(i + 1)),
	);
	workspace.store.replaceChapters("raw", raw);
	workspace.store.replaceChapters("human", human);
	const groups: AlignmentGroup[] = human.map((c) => ({
		raw: { from: c.index, to: c.index },
		human: { from: c.index, to: c.index },
		confidence: 0.9,
		method: "auto",
	}));
	workspace.store.saveAlignment(groups);
}

/**
 * A fake engine and a provider that serves it for every engine id. With
 * `store`, the provider goes through the clearance gate (no backoff), as the
 * CLI's does.
 */
export function fakeProvider(options: FakeEngineOptions = {}, store?: Store) {
	const fake = createFakeEngine(options);
	const ungated: EngineProvider = () => ({ kind: "ready", engine: fake });
	const engines = store ? clearanceGate(ungated, store, 0) : ungated;
	return { fake, engines };
}

/** Runs every job of a step in order, then `finish`, the way a run that reaches `finished` would. */
export async function runStep(step: Step<Job>): Promise<void> {
	const signal = new AbortController().signal;
	for (const job of step.jobs) await step.worker(job, signal);
	await step.finish?.(signal);
}
