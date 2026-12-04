// The novel folder: tsuzuki.json, the database and the hand-editable files in learned/.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Workspace, WorkspacePaths } from "../core/store.ts";
import {
	type Book,
	DEFAULT_CONFIG,
	type ExamplePassage,
	type Glossary,
	type Learned,
	type NovelConfig,
	type VoiceSheet,
} from "../core/types.ts";
import { parseConfig } from "./config.ts";
import { openStore } from "./db.ts";

/** Length ratio used before learn has measured one. */
const DEFAULT_LENGTH_RATIO = 3;

/** File-system-safe name for the book's EPUB. Keeps CJK letters; falls back to "book". */
function slugify(title: string): string {
	const slug = title
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "book";
}

/**
 * Absolute paths inside a novel folder. The EPUB is named after `title`;
 * `Workspace.paths` always passes the configured title.
 */
export function workspacePaths(dir: string, title = "book"): WorkspacePaths {
	const root = resolve(dir);
	const learnedDir = join(root, "learned");
	return {
		root,
		config: join(root, "tsuzuki.json"),
		database: join(root, "tsuzuki.db"),
		learnedDir,
		glossary: join(learnedDir, "glossary.json"),
		styleGuide: join(learnedDir, "style-guide.md"),
		examples: join(learnedDir, "examples.json"),
		voices: join(learnedDir, "voices.json"),
		learnedStats: join(learnedDir, "stats.json"),
		chaptersDir: join(root, "out", "chapters"),
		epub: join(root, "out", `${slugify(title)}.epub`),
		evalDir: join(root, "eval"),
	};
}

/**
 * Synchronous twin of `writeFileAtomic` from src/core/fs.ts (temp file, then
 * rename). The Workspace contract is synchronous, so the async one cannot be awaited here.
 */
function writeFileAtomicSync(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(temp, content);
	renameSync(temp, path);
}

function writeJson(path: string, value: unknown): void {
	writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readConfig(path: string): NovelConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : error}`);
	}
	return parseConfig(parsed);
}

/** Creates a novel folder with tsuzuki.json holding every default. Refuses an existing workspace. */
export function initWorkspace(dir: string, book: Book): Workspace {
	const paths = workspacePaths(dir, book.title);
	if (existsSync(paths.config)) throw new Error(`${paths.config} already exists`);
	const config = parseConfig({ book, ...DEFAULT_CONFIG });
	for (const folder of [paths.learnedDir, paths.chaptersDir, paths.evalDir]) {
		mkdirSync(folder, { recursive: true });
	}
	writeJson(paths.config, config);
	return createWorkspace(paths.root, config);
}

/** Opens an existing novel folder. Throws when tsuzuki.json is missing or invalid. */
export function openWorkspace(dir: string): Workspace {
	const config = workspacePaths(dir).config;
	if (!existsSync(config)) {
		throw new Error(`No tsuzuki.json in ${resolve(dir)}. Run "tsuzuki init" first.`);
	}
	return createWorkspace(resolve(dir), readConfig(config));
}

function createWorkspace(root: string, initial: NovelConfig): Workspace {
	let config = initial;
	const store = openStore(workspacePaths(root).database);
	const paths = () => workspacePaths(root, config.book.title);
	const readJson = <T>(path: string, fallback: T): T =>
		existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;

	return {
		get paths() {
			return paths();
		},
		get config() {
			return config;
		},
		store,

		saveConfig(next) {
			const valid = parseConfig(next);
			writeJson(paths().config, valid);
			config = valid;
		},

		loadLearned() {
			const p = paths();
			if (!existsSync(p.glossary)) return null;
			const glossary: Glossary = JSON.parse(readFileSync(p.glossary, "utf8"));
			const examples: ExamplePassage[] = readJson(p.examples, []);
			const voices: VoiceSheet[] = readJson(p.voices, []);
			const stats: { lengthRatio?: number } = readJson(p.learnedStats, {});
			return {
				glossary,
				styleGuide: existsSync(p.styleGuide) ? readFileSync(p.styleGuide, "utf8") : "",
				examples,
				voices,
				lengthRatio: stats.lengthRatio ?? DEFAULT_LENGTH_RATIO,
			} satisfies Learned;
		},

		saveLearned(learned) {
			const p = paths();
			if (learned.glossary) writeJson(p.glossary, learned.glossary);
			if (learned.styleGuide !== undefined) writeFileAtomicSync(p.styleGuide, learned.styleGuide);
			if (learned.examples) writeJson(p.examples, learned.examples);
			if (learned.voices) writeJson(p.voices, learned.voices);
			if (learned.lengthRatio !== undefined) {
				writeJson(p.learnedStats, { lengthRatio: learned.lengthRatio });
			}
		},

		close: () => store.close(),
	};
}
