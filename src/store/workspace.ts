// The novel folder: tsuzuki.json, the database and the hand-editable files in learned/.

import { randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readInside } from "../core/fs.ts";
import type { Store, Workspace, WorkspacePaths } from "../core/store.ts";
import {
	type Book,
	DEFAULT_CONFIG,
	type ExamplePassage,
	type Glossary,
	type NovelConfig,
	type SavedLearned,
	type VoiceSheet,
} from "../core/types.ts";
import { parseConfig } from "./config.ts";
import { openStore } from "./db.ts";

/** Length ratio used before learn has measured one. */
const DEFAULT_LENGTH_RATIO = 3;

/**
 * Meta key holding the stamp of `learned/`: `"<generation> <nonce>"`, the
 * clearance generation it was saved at (ADR 0001) and a value new to each
 * save, so two saves at one generation differ (ADR 0002). A bare number from
 * schema 4 reads as that generation. The Store has no delete, so an unstamped
 * bundle holds a value that matches neither.
 */
const LEARNED_GENERATION = "learned_generation";
const UNSTAMPED = "none";
const STAMP = /^(\d+)(?: \S+)?$/;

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

function readConfig(root: string, path: string): NovelConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readInside(root, path)?.toString("utf8") ?? "");
	} catch (error) {
		throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : error}`);
	}
	return parseConfig(parsed);
}

/**
 * Creates a novel folder with tsuzuki.json holding every default, with `overrides`
 * (init's provider blocks) written over them. Refuses an existing workspace.
 */
export function initWorkspace(
	dir: string,
	book: Book,
	overrides: Partial<Omit<NovelConfig, "book">> = {},
): Workspace {
	const paths = workspacePaths(dir, book.title);
	if (existsSync(paths.config)) throw new Error(`${paths.config} already exists`);
	const config = parseConfig({ book, ...DEFAULT_CONFIG, ...overrides });
	for (const folder of [paths.learnedDir, paths.chaptersDir, paths.evalDir]) {
		mkdirSync(folder, { recursive: true });
	}
	writeJson(paths.config, config);
	return createWorkspace(paths.root, config);
}

/** What `<novel>/tsuzuki.lock` holds while a mutating command runs. */
type LockFile = { pid: number; command: string; startedAt: string };

/** True when `pid` is a running process (EPERM means it runs as another user). */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

function readLock(path: string): LockFile | null {
	try {
		const lock: Partial<LockFile> = JSON.parse(
			readInside(dirname(path), path)?.toString("utf8") ?? "",
		);
		return typeof lock.pid === "number"
			? { pid: lock.pid, command: "", startedAt: "", ...lock }
			: null;
	} catch {
		return null;
	}
}

/** Who holds a novel's `tsuzuki.lock`: `alive` is false for a lock a dead process left, `own` true for this process. */
export type LockStatus = LockFile & { alive: boolean; own: boolean };

/** Reads `<dir>/tsuzuki.lock` without taking it; null when no command holds the novel. */
export function lockStatus(dir: string): LockStatus | null {
	const lock = readLock(join(resolve(dir), "tsuzuki.lock"));
	return lock && { ...lock, alive: isAlive(lock.pid), own: lock.pid === process.pid };
}

/**
 * Creates the lock for `command`, or throws a plain sentence when a live
 * process holds it. A lock left by a dead process is replaced. The content is
 * written to a temp file and hard-linked into place, so the lock is created
 * exclusively (like `wx`) and never seen half-written.
 */
function acquireLock(path: string, command: string): void {
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	const mine: LockFile = { pid: process.pid, command, startedAt: new Date().toISOString() };
	writeFileSync(temp, `${JSON.stringify(mine)}\n`);
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				linkSync(temp, path);
				return;
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			}
			const held = readLock(path);
			if (attempt > 0 || (held && isAlive(held.pid))) {
				const started = held ? new Date(held.startedAt).toTimeString().slice(0, 5) : "?";
				throw new Error(
					`Another tsuzuki command (${held?.command || "unknown"}, started ${started}) is using this novel. Wait for it, or stop it first.`,
				);
			}
			rmSync(path, { force: true });
		}
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Removes the lock if this process still holds it. */
function releaseLock(path: string): void {
	if (readLock(path)?.pid === process.pid) rmSync(path, { force: true });
}

/**
 * Opens an existing novel folder. Throws when tsuzuki.json is missing or invalid.
 * With `exclusive` (the command's name), takes `<novel>/tsuzuki.lock` until
 * `close()`, so only one mutating command runs per novel; read-only commands omit it.
 */
export function openWorkspace(dir: string, options: { exclusive?: string } = {}): Workspace {
	const root = resolve(dir);
	const config = workspacePaths(root).config;
	if (!existsSync(config)) {
		throw new Error(`No tsuzuki.json in ${root}. Run "tsuzuki init" first.`);
	}
	if (options.exclusive === undefined) return createWorkspace(root, readConfig(root, config));
	const lock = join(root, "tsuzuki.lock");
	acquireLock(lock, options.exclusive);
	try {
		return createWorkspace(root, readConfig(root, config), () => releaseLock(lock));
	} catch (error) {
		releaseLock(lock);
		throw error;
	}
}

/** The generation in a learned stamp, or null for none or an unstamped bundle. */
function stampGeneration(stamp: string | null): number | null {
	const match = STAMP.exec(stamp ?? "");
	return match ? Number(match[1]) : null;
}

/**
 * Reads the learned bundle in `paths` with its stamp from `store` (what
 * `Workspace.loadLearned` does). Every file is read through `readInside`, so
 * a link that leads out of the novel folder throws. The stamp is read before
 * and after the files, and the generation is null unless both reads return
 * the same stamp: a save that overlaps the read, at any generation, makes the
 * bundle stale (U29). Anything but a file (a folder a failed save left, say)
 * reads as absent.
 */
export function readLearned(
	paths: WorkspacePaths,
	store: Pick<Store, "getMeta">,
): SavedLearned | null {
	const text = (path: string) => readInside(paths.root, path)?.toString("utf8") ?? null;
	const json = <T>(path: string, fallback: T): T => {
		const content = text(path);
		return content === null ? fallback : JSON.parse(content);
	};
	const before = store.getMeta(LEARNED_GENERATION);
	const glossaryText = text(paths.glossary);
	if (glossaryText === null) return null;
	const glossary: Glossary = JSON.parse(glossaryText);
	const examples: ExamplePassage[] = json(paths.examples, []);
	const voices: VoiceSheet[] = json(paths.voices, []);
	const stats: { lengthRatio?: number } = json(paths.learnedStats, {});
	const styleGuide = text(paths.styleGuide) ?? "";
	const after = store.getMeta(LEARNED_GENERATION);
	return {
		glossary,
		styleGuide,
		examples,
		voices,
		lengthRatio: stats.lengthRatio ?? DEFAULT_LENGTH_RATIO,
		generation: before === after ? stampGeneration(after) : null,
	};
}

// What `novelRevision` looks at, relative to the novel folder.
const REVISION_FILES = [
	"tsuzuki.db",
	"tsuzuki.db-wal",
	"tsuzuki.json",
	"tsuzuki.lock",
	join("learned", "glossary.json"),
	join("learned", "style-guide.md"),
	join("learned", "examples.json"),
	join("learned", "voices.json"),
	join("learned", "stats.json"),
];

/**
 * A string that changes whenever the novel in `dir` may have: built from
 * `stat` of the database, its WAL, `tsuzuki.json`, the lock and the learned
 * files (each saved chapter changes the WAL). It opens no database, so a page
 * can poll it while a run writes (U32).
 */
export function novelRevision(dir: string): string {
	const root = resolve(dir);
	return REVISION_FILES.map((name) => {
		const stats = statSync(join(root, name), { bigint: true, throwIfNoEntry: false });
		return stats ? `${stats.ino}:${stats.size}:${stats.mtimeNs}` : "-";
	}).join("|");
}

/** `onClose` runs after the database is closed, even when closing it throws. */
function createWorkspace(root: string, initial: NovelConfig, onClose = () => {}): Workspace {
	let config = initial;
	const store = openStore(workspacePaths(root).database);
	const paths = () => workspacePaths(root, config.book.title);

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

		loadLearned: () => readLearned(paths(), store),

		// Unstamped from before the first write until after the last, so a failure in
		// between leaves the whole bundle stale (ADR 0001, A20). The nonce tells this
		// save from any other at the same generation (U29).
		saveLearned(learned, generation) {
			const p = paths();
			store.setMeta(LEARNED_GENERATION, UNSTAMPED);
			rmSync(join(p.learnedDir, "style-basis.json"), { force: true });
			if (learned.glossary) writeJson(p.glossary, learned.glossary);
			if (learned.styleGuide !== undefined) writeFileAtomicSync(p.styleGuide, learned.styleGuide);
			if (learned.examples) writeJson(p.examples, learned.examples);
			if (learned.voices) writeJson(p.voices, learned.voices);
			if (learned.lengthRatio !== undefined) {
				writeJson(p.learnedStats, { lengthRatio: learned.lengthRatio });
			}
			store.setMeta(LEARNED_GENERATION, `${generation} ${randomUUID()}`);
		},

		close() {
			try {
				store.close();
			} finally {
				onClose();
			}
		},
	};
}
