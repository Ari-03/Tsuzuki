// The EPUB download (B3, U21 and U27): a file is served only while its
// manifest vouches for it, and the bytes served are the bytes that were checked.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportNovel } from "../../../src/app/index.ts";
import type { Workspace } from "../../../src/core/store.ts";
import {
	type Chapter,
	type ChapterNotes,
	type Translation,
	ZERO_USAGE,
} from "../../../src/core/types.ts";
import { initWorkspace } from "../../../src/store/index.ts";
import { epubResponse } from "./download.ts";
import { epubDownload, exportView } from "./views.ts";

// Raw 1..4, fan 1..2 paired 1↔1 and 2↔2, raw 3 and 4 translated.
const RAW = 4;
const HUMAN = 2;

let root = "";
let workspace: Workspace;

const chapter = (side: Chapter["side"], index: number): Chapter => ({
	side,
	index,
	title: `${side} ${index}`,
	text: side === "raw" ? `原文第${index}章。`.repeat(20) : `Fan text ${index}.`,
	sourceRef: `${index}.txt`,
	sha256: `${side}-${index}`,
});

const notes = (rawIndex: number, minors = false): ChapterNotes => ({
	rawIndex,
	summary: "",
	terms: [],
	contentFlags: { sexualContent: "none", minorsInSexualContent: minors, checkRefused: false },
	model: "claude-haiku-5-5",
	generation: workspace.store.clearance(),
	promptHash: null,
});

const row = (rawIndex: number, runId: number): Translation => ({
	rawIndex,
	purpose: "translate",
	runId,
	engine: "claude-api",
	model: "claude-sonnet-5-5",
	requested: {
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		effort: "medium",
		thinking: "adaptive",
	},
	attempts: 1,
	usage: ZERO_USAGE,
	costUsd: 0.01,
	costIsEstimate: false,
	createdAt: "2026-12-04T00:00:00.000Z",
	generation: workspace.store.clearance(),
	status: "done",
	text: `# Chapter ${rawIndex}\n\nMachine text ${rawIndex}.`,
	findings: [],
	prefixHash: "prefix",
	promptHash: `prompt-${rawIndex}`,
});

// Every machine row raised to the current generation, so only the fan chapters can make a file invalid.
const restampAll = () => {
	for (let i = HUMAN + 1; i <= RAW; i++) {
		expect(
			workspace.store.restampTranslation(
				i,
				"translate",
				`prompt-${i}`,
				workspace.store.clearance(),
			),
		).toBe(true);
	}
};

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "tsuzuki-download-"));
	workspace = initWorkspace(join(root, "novel"), { title: "Book", author: null, sourceLang: "zh" });
	const { store } = workspace;
	store.replaceChapters(
		"raw",
		Array.from({ length: RAW }, (_, i) => chapter("raw", i + 1)),
	);
	store.replaceChapters(
		"human",
		Array.from({ length: HUMAN }, (_, i) => chapter("human", i + 1)),
	);
	store.saveAlignment(
		Array.from({ length: HUMAN }, (_, i) => ({
			raw: { from: i + 1, to: i + 1 },
			human: { from: i + 1, to: i + 1 },
			confidence: 1,
			method: "auto" as const,
		})),
	);
	for (let i = 1; i <= RAW; i++) store.saveNotes(notes(i));
	const runId = store.startRun("translate");
	for (let i = HUMAN + 1; i <= RAW; i++) store.saveTranslation(row(i, runId), []);
	await exportNovel(workspace, { withHuman: true, epubPath: null });
});

afterEach(() => {
	workspace.close();
	rmSync(root, { recursive: true, force: true });
});

const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer());

test("a fresh build is served whole, with the file's name", async () => {
	const response = epubResponse(workspace);
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("application/epub+zip");
	expect(response.headers.get("content-disposition")).toContain('filename="book.epub"');
	expect((await bytesOf(response)).equals(readFileSync(workspace.paths.epub))).toBe(true);
	expect(exportView(workspace).currency).toBe("current");
});

test("U21: a raw chapter whose fan chapter is in the file gets blocked: 409", () => {
	workspace.store.saveNotes(notes(2, true));
	restampAll();
	expect(epubDownload(workspace)).toMatchObject({ status: 409 });
	expect(epubResponse(workspace).status).toBe(409);
	expect(exportView(workspace).currency).toBe("invalid");
});

test("U21: a reimport that cleared the alignment: 409", () => {
	workspace.store.saveAlignment([]);
	restampAll();
	expect(epubDownload(workspace)).toMatchObject({ status: 409 });
	expect(epubResponse(workspace).status).toBe(409);
});

test("U27: a file swapped under an unchanged manifest is refused, and none of it is served", async () => {
	writeFileSync(workspace.paths.epub, "PK swapped bytes that no build made");
	const response = epubResponse(workspace);
	expect(response.status).toBe(409);
	expect(await response.text()).not.toContain("swapped");
});

test("U27: the bytes served are the bytes that were checked, even if the file changes after", async () => {
	const built = readFileSync(workspace.paths.epub);
	const response = epubResponse(workspace);
	writeFileSync(workspace.paths.epub, "PK swapped bytes that no build made");
	const served = await bytesOf(response);
	expect(served.equals(built)).toBe(true);
	expect(served.toString("latin1")).not.toContain("swapped");
});

test("before the first build there is nothing to download: 404", () => {
	rmSync(workspace.paths.epub);
	expect(epubResponse(workspace).status).toBe(404);
	expect(exportView(workspace).epub).toBeNull();
});
