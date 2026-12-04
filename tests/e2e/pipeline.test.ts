// The whole pipeline for each source language, through the CLI, on the fake engine.

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import type { SourceLang } from "../../src/core/types.ts";
import { NOTES_SCHEMA } from "../../src/knowledge/index.ts";
import {
	BOOKS,
	fakeEngines,
	HOLDOUT,
	HUMAN,
	makeFixtures,
	prepareNovel,
	RAW,
	reply,
	statusJson,
	tsuzuki,
} from "./helpers.ts";

const LANGS: SourceLang[] = ["zh", "ko", "ja"];

describe.each(LANGS)("pipeline (%s)", (lang) => {
	test("init → import → align → learn → prepass → translate → export → status", async () => {
		const { engines, fake } = fakeEngines(lang);
		const { novel, cleanup } = await prepareNovel(lang, engines);
		try {
			const translate = await tsuzuki(["translate", "-C", novel], engines);
			expect(translate.code).toBe(0);
			expect(translate.stdout).toContain("translate finished: 3 done");

			const exported = await tsuzuki(["export", "-C", novel], engines);
			expect(exported.code).toBe(0);

			const translated = Array.from({ length: RAW - HUMAN }, (_, i) => HUMAN + 1 + i);
			const files = readdirSync(join(novel, "out", "chapters")).sort();
			expect(files).toEqual(translated.map((n) => `${String(n).padStart(4, "0")}.md`));

			const epubFile = readdirSync(join(novel, "out")).find((f) => f.endsWith(".epub"));
			expect(epubFile).toBeDefined();
			const epub = await Epub.from(join(novel, "out", epubFile ?? ""), { readonly: true });
			try {
				const spine = await epub.getSpineItems();
				const texts = await Promise.all(
					spine.map((item) => epub.readItemContents(item.id, "utf-8")),
				);
				expect(texts).toHaveLength(translated.length);
				translated.forEach((n, i) => {
					expect(texts[i]).toContain(`Chapter ${n}`);
				});
			} finally {
				epub.discardAndClose();
			}

			const status = await statusJson(novel, engines);
			expect(status.spend.totalUsd).toBeGreaterThan(0);
			expect(status.chapters.translate.pending).toBe(0);
			expect(status.chapters.translate.done).toBe(translated.length);
			expect(fake.calls.length).toBeGreaterThan(0);
		} finally {
			cleanup();
		}
	});
});

test("a training chapter the content check flags is sent only in its own check", async () => {
	const flagged = 5;
	const { engines, fake } = fakeEngines("zh", (request) =>
		request.json === NOTES_SCHEMA && request.body.startsWith(`Chapter ${flagged}:`)
			? {
					kind: "ok",
					text: JSON.stringify({
						summary: "",
						terms: [],
						contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
					}),
				}
			: reply("zh", request),
	);
	const { novel, cleanup } = await prepareNovel("zh", engines);
	try {
		expect((await tsuzuki(["translate", "-C", novel], engines)).code).toBe(0);
		const texts = [BOOKS.zh.raw(flagged)[0] ?? "-", BOOKS.zh.human(flagged)[0] ?? "-"];
		const carrying = fake.calls.filter((c) =>
			texts.some((text) => `${c.prefix}\n${c.body}`.includes(text)),
		);
		expect(carrying).toHaveLength(1);
		expect(carrying[0]?.json).toBe(NOTES_SCHEMA);
		expect(fake.calls.filter((c) => c.purpose === "translate")).toHaveLength(RAW - HUMAN);
	} finally {
		cleanup();
	}
});

test("learn reports pairs left out and a rebuild from the run's final state", async () => {
	const { engines } = fakeEngines("zh");
	const { root, novel, cleanup } = await makeFixtures("zh");
	try {
		const setup = [
			["init", novel, "--lang", "zh", "--title", "Test"],
			["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
			["align", "-C", novel],
		];
		for (const args of setup) expect((await tsuzuki(args, engines)).code).toBe(0);

		// Every pair is checked during the run, so none is left out of a clean book.
		const first = await tsuzuki(["learn", "-C", novel, "--holdout", String(HOLDOUT)], engines);
		expect(first.code).toBe(0);
		expect(first.stdout).not.toContain("left out of learning");
		expect(first.stdout).not.toContain("was rebuilt");

		// A new holdout makes the glossary stale; `finish` rebuilds it and says why.
		const again = await tsuzuki(["learn", "-C", novel, "--holdout", String(HOLDOUT + 1)], engines);
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("The glossary was rebuilt because the holdout changed.");
		expect(again.stdout).not.toContain("left out of learning");
	} finally {
		cleanup();
	}
});
