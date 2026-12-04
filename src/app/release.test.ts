import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "../core/store.ts";
import type { Chapter, GlossaryEntry } from "../core/types.ts";
import { initWorkspace } from "../store/index.ts";
import { releasedLearned } from "./release.ts";

let root = "";
let workspace: Workspace;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "tsuzuki-release-"));
	workspace = initWorkspace(join(root, "novel"), { title: "T", author: null, sourceLang: "zh" });
});
afterEach(() => {
	workspace.close();
	rmSync(root, { recursive: true, force: true });
});

const entry = (source: string, origin: GlossaryEntry["origin"]): GlossaryEntry => ({
	source,
	rendering: `${source} in English`,
	type: "character",
	gender: "unknown",
	aliases: [],
	status: origin === "prepass" ? "provisional" : "locked",
	origin,
	acceptedRenderings: [],
	reading: null,
	allowShort: false,
	chapterCount: 1,
	firstSeen: 1,
	note: null,
});

const chapter = (sha256: string): Chapter => ({
	side: "raw",
	index: 1,
	title: "第1章",
	text: "正文",
	sourceRef: "1.txt",
	sha256,
});

function saveBundle() {
	workspace.saveLearned(
		{
			glossary: {
				version: 1,
				sourceLang: "zh",
				entries: [entry("王明", "manual"), entry("李华", "human"), entry("青云", "prepass")],
			},
			styleGuide: "Plain past tense.",
			examples: [{ rawIndex: 1, source: "正文", translation: "Text." }],
			voices: [{ source: "王明", name: "Wang Ming", voice: "Curt." }],
			lengthRatio: 2,
		},
		workspace.store.clearance(),
	);
}

test("nothing learned: not there, nothing shown", () => {
	expect(releasedLearned(workspace)).toEqual({
		exists: false,
		current: false,
		reason: "nothing was learned yet",
		glossary: [],
		hidden: 0,
		styleGuide: "",
		voices: [],
		examples: [],
	});
});

test("a current bundle is shown whole", () => {
	saveBundle();
	const released = releasedLearned(workspace);
	expect(released).toMatchObject({ exists: true, current: true, reason: null, hidden: 0 });
	expect(released.glossary.map((e) => e.source)).toEqual(["王明", "李华", "青云"]);
	expect(released.styleGuide).toBe("Plain past tense.");
	expect(released.voices).toHaveLength(1);
	expect(released.examples).toHaveLength(1);
});

test("a stale bundle shows only the manual entries, and counts the rest as hidden", () => {
	workspace.store.replaceChapters("raw", [chapter("a")]);
	saveBundle();
	workspace.store.replaceChapters("raw", [chapter("b")]);
	const released = releasedLearned(workspace);
	expect(released).toEqual({
		exists: true,
		current: false,
		reason: "raw chapters were reimported with changed text",
		glossary: [entry("王明", "manual")],
		hidden: 2,
		styleGuide: "",
		voices: [],
		examples: [],
	});
	expect(JSON.stringify(released)).not.toContain("李华");
});
