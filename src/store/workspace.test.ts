import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type Glossary } from "../core/types.ts";
import { initWorkspace, lockStatus, openWorkspace, parseConfig, workspacePaths } from "./index.ts";
import { acquireLock, novelRevision, readLearned } from "./workspace.ts";

let dir: string;
beforeEach(() => {
	dir = join(mkdtempSync(join(tmpdir(), "tsuzuki-ws-")), "novel");
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

const book = { title: "My Novel", author: null, sourceLang: "ko" } as const;

const glossary: Glossary = {
	version: 1,
	sourceLang: "ko",
	entries: [
		{
			source: "철수",
			rendering: "Cheolsu",
			type: "character",
			gender: "male",
			aliases: [],
			status: "locked",
			origin: "human",
			acceptedRenderings: [],
			reading: null,
			allowShort: false,
			chapterCount: 12,
			firstSeen: 1,
			note: null,
		},
	],
};

test("init then open yields the defaults, and reopening sees saved data", () => {
	const ws = initWorkspace(dir, book);
	expect(ws.config).toEqual({ book, ...DEFAULT_CONFIG });
	for (const folder of [ws.paths.learnedDir, ws.paths.chaptersDir, ws.paths.evalDir]) {
		expect(existsSync(folder)).toBe(true);
	}
	expect(ws.paths.epub).toBe(join(ws.paths.root, "out", "my-novel.epub"));
	expect(JSON.parse(readFileSync(ws.paths.config, "utf8"))).toEqual({ book, ...DEFAULT_CONFIG });
	ws.store.setHoldout(301);
	ws.close();

	const again = openWorkspace(dir);
	expect(again.config).toEqual({ book, ...DEFAULT_CONFIG });
	expect(again.store.getMeta("holdout_raw_from")).toBe("301");
	again.close();
});

test("init refuses an existing workspace; open refuses a missing one", () => {
	initWorkspace(dir, book).close();
	expect(() => initWorkspace(dir, book)).toThrow(/already exists/);
	expect(() => openWorkspace(join(dir, "elsewhere"))).toThrow(/No tsuzuki.json/);
});

test("saveConfig validates, persists and updates paths", () => {
	const ws = initWorkspace(dir, book);
	ws.saveConfig({ ...ws.config, budgetUsd: 60, book: { ...book, title: "続き" } });
	expect(ws.config.budgetUsd).toBe(60);
	expect(ws.paths.epub).toEndWith("続き.epub");
	expect(() => ws.saveConfig({ ...ws.config, budgetUsd: -1 })).toThrow(/budgetUsd/);
	ws.close();
	const again = openWorkspace(dir);
	expect(again.config.budgetUsd).toBe(60);
	again.close();
});

test("loadLearned is null before learn; saveLearned writes only the keys given and stamps them", () => {
	const ws = initWorkspace(dir, book);
	expect(ws.loadLearned()).toBeNull();

	ws.saveLearned({ styleGuide: "# Style\n\nKeep honorifics." }, 1);
	expect(ws.loadLearned()).toBeNull();
	ws.saveLearned({ glossary }, 1);
	expect(readFileSync(ws.paths.styleGuide, "utf8")).toBe("# Style\n\nKeep honorifics.");
	expect(readFileSync(ws.paths.glossary, "utf8")).toBe(`${JSON.stringify(glossary, null, 2)}\n`);
	expect(ws.loadLearned()).toEqual({
		glossary,
		styleGuide: "# Style\n\nKeep honorifics.",
		examples: [],
		voices: [],
		lengthRatio: 3,
		generation: 1,
	});

	const examples = [{ rawIndex: 3, source: "철수가 웃었다.", translation: "Cheolsu laughed." }];
	ws.saveLearned({ examples, lengthRatio: 2.4 }, 1);
	expect(ws.loadLearned()).toMatchObject({ examples, lengthRatio: 2.4, voices: [] });
	ws.close();
});

test("a partial save leaves the other files alone and stamps the whole bundle", () => {
	const ws = initWorkspace(dir, book);
	ws.saveLearned({ glossary, styleGuide: "Guide.", lengthRatio: 2 }, 1);
	const guide = readFileSync(ws.paths.styleGuide, "utf8");
	const next = { ...glossary, entries: [] };
	ws.saveLearned({ glossary: next }, 4);
	expect(readFileSync(ws.paths.styleGuide, "utf8")).toBe(guide);
	expect(ws.loadLearned()).toMatchObject({ glossary: next, lengthRatio: 2, generation: 4 });
	ws.close();
});

test("A20: a save that fails partway leaves the bundle unstamped until one succeeds", () => {
	const ws = initWorkspace(dir, book);
	ws.saveLearned({ glossary }, 1);
	mkdirSync(ws.paths.examples);
	const learned = { glossary, styleGuide: "New guide.", examples: [], voices: [] };
	expect(() => ws.saveLearned(learned, 2)).toThrow();
	expect(readFileSync(ws.paths.styleGuide, "utf8")).toBe("New guide.");
	expect(ws.loadLearned()?.generation).toBeNull();

	rmSync(ws.paths.examples, { recursive: true });
	ws.saveLearned(learned, 2);
	expect(ws.loadLearned()?.generation).toBe(2);
	ws.close();
});

test("saveLearned leaves schema 2's learned/style-basis.json alone: no record proves Tsuzuki wrote it", () => {
	const ws = initWorkspace(dir, book);
	const leftover = join(ws.paths.learnedDir, "style-basis.json");
	writeFileSync(leftover, "[]");
	ws.saveLearned({ glossary }, 1);
	expect(readFileSync(leftover, "utf8")).toBe("[]");
	expect(ws.loadLearned()?.generation).toBe(1);
	ws.close();
});

test("open reports a broken tsuzuki.json", () => {
	initWorkspace(dir, book).close();
	writeFileSync(workspacePaths(dir).config, "{ nope");
	expect(() => openWorkspace(dir)).toThrow(/Cannot read/);
});

test("parseConfig names the bad field", () => {
	const good = { book, ...DEFAULT_CONFIG };
	expect(parseConfig(good)).toEqual(good);
	expect(() => parseConfig({ ...good, translate: { ...good.translate, model: "gpt-9" } })).toThrow(
		/translate\.model "gpt-9" is not a model/,
	);
	expect(() => parseConfig({ ...good, cheap: { ...good.cheap, engine: "openai-api" } })).toThrow(
		/cheap\.model "claude-haiku-5-5" cannot run on engine openai-api/,
	);
	expect(() =>
		parseConfig({ ...good, fallback: { ...good.fallback, engine: "claude-plan" } }),
	).toThrow(/fallback\.model/);
	expect(() => parseConfig({ ...good, budgetUsd: -5 })).toThrow(/budgetUsd must be at least 0/);
	expect(() => parseConfig({ ...good, concurrency: 1.5 })).toThrow(/concurrency/);
	expect(() => parseConfig({ ...good, book: { ...book, sourceLang: "fr" } })).toThrow(
		/book\.sourceLang/,
	);
	expect(() =>
		parseConfig({ ...good, qc: { ...good.qc, paragraphRatio: { min: 2, max: 1 } } }),
	).toThrow(/qc\.paragraphRatio/);
	expect(() => parseConfig({ ...good, context: undefined })).toThrow(/context must be an object/);
	expect(parseConfig({ ...good, fallback: null, budgetUsd: 25 })).toMatchObject({
		fallback: null,
		budgetUsd: 25,
	});
});

test("a tsuzuki.json without an export block loads with withHuman off", () => {
	const { export: _, ...older } = { book, ...DEFAULT_CONFIG };
	expect(parseConfig(older).export).toEqual({ withHuman: false });
	const good = { book, ...DEFAULT_CONFIG };
	expect(parseConfig({ ...good, export: { withHuman: true } }).export).toEqual({ withHuman: true });
	expect(() => parseConfig({ ...good, export: { withHuman: "yes" } })).toThrow(
		/export\.withHuman must be true or false/,
	);
});

test("initWorkspace writes the model blocks it is given over the defaults", () => {
	const openai = {
		translate: { ...DEFAULT_CONFIG.translate, engine: "openai-api", model: "gpt-6.2-sol" },
		cheap: { ...DEFAULT_CONFIG.cheap, engine: "openai-api", model: "gpt-6-luna" },
		fallback: null,
	} as const;
	const ws = initWorkspace(dir, book, openai);
	expect(ws.config).toEqual({ book, ...DEFAULT_CONFIG, ...openai });
	ws.close();
});

test("an exclusive open holds tsuzuki.lock until close; a second one is refused", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const first = openWorkspace(dir, { exclusive: "translate" });
	expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({
		pid: process.pid,
		command: "translate",
	});
	expect(() => openWorkspace(dir, { exclusive: "learn" })).toThrow(
		/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\. Wait for it, or stop it first\.$/,
	);
	const reader = openWorkspace(dir);
	reader.close();
	expect(existsSync(lock)).toBe(true);
	first.close();
	expect(existsSync(lock)).toBe(false);
	openWorkspace(dir, { exclusive: "learn" }).close();
});

test("a lock left by a dead process is taken over", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const dead = Bun.spawnSync(["true"]).pid;
	writeFileSync(lock, JSON.stringify({ pid: dead, command: "translate", startedAt: "x" }));
	const ws = openWorkspace(dir, { exclusive: "prepass" });
	expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({
		pid: process.pid,
		command: "prepass",
	});
	ws.close();
	expect(existsSync(lock)).toBe(false);
});

test("U46: of two reclaimers of one dead lock, exactly one holds the novel", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const dead = Bun.spawnSync(["true"]).pid;
	writeFileSync(lock, JSON.stringify({ pid: dead, command: "translate", startedAt: "x" }));
	// Both read the dead holder. The second reclaims and takes the lock while the first waits
	// between its read and its reclaim, then the first goes on.
	let raced = false;
	const first = () =>
		acquireLock(lock, "first", () => {
			if (raced) return;
			raced = true;
			acquireLock(lock, "second");
		});
	expect(first).toThrow(/^Another tsuzuki command \(second, started/);
	expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ command: "second" });
	expect(readdirSync(join(lock, "..")).filter((name) => name.startsWith("tsuzuki.lock."))).toEqual(
		[],
	);
});

test("lockStatus is null without a lock and names this process while it holds one", () => {
	initWorkspace(dir, book).close();
	expect(lockStatus(dir)).toBeNull();
	const ws = openWorkspace(dir, { exclusive: "translate from the web UI" });
	expect(lockStatus(dir)).toEqual({
		pid: process.pid,
		command: "translate from the web UI",
		startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
		alive: true,
		own: true,
	});
	ws.close();
	expect(lockStatus(dir)).toBeNull();
});

test("lockStatus reports a lock left by a dead process as not alive, and does not take it", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const dead = Bun.spawnSync(["true"]).pid;
	const held = { pid: dead, command: "learn", startedAt: "2026-12-04T09:10:00.000Z" };
	writeFileSync(lock, JSON.stringify(held));
	expect(lockStatus(dir)).toEqual({ ...held, alive: false, own: false });
	expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual(held);
});

test("lockStatus reports another live process as alive and not own", () => {
	initWorkspace(dir, book).close();
	const lock = join(workspacePaths(dir).root, "tsuzuki.lock");
	const other = Bun.spawn(["sleep", "5"]);
	try {
		writeFileSync(lock, JSON.stringify({ pid: other.pid, command: "translate", startedAt: "x" }));
		expect(lockStatus(dir)).toMatchObject({ pid: other.pid, alive: true, own: false });
	} finally {
		other.kill();
	}
});

describe("loadLearned reads only inside the novel folder (U23)", () => {
	const SECRET = "OUTSIDE-SECRET-TEXT";
	const outside: Record<string, string> = {
		"glossary.json": JSON.stringify({
			...glossary,
			entries: [{ ...glossary.entries[0], source: SECRET }],
		}),
		"style-guide.md": `# ${SECRET}`,
		"examples.json": JSON.stringify([{ rawIndex: 1, source: SECRET, translation: SECRET }]),
		"voices.json": JSON.stringify([{ source: SECRET, name: SECRET, voice: SECRET }]),
		"stats.json": JSON.stringify({ lengthRatio: 7, note: SECRET }),
	};

	for (const name of Object.keys(outside)) {
		test(`learned/${name} linked out of the folder throws, and its text reaches no return value`, () => {
			const ws = initWorkspace(dir, book);
			try {
				ws.saveLearned(
					{ glossary, styleGuide: "Guide.", examples: [], voices: [], lengthRatio: 2 },
					1,
				);
				const target = join(dir, "..", `outside-${name}`);
				writeFileSync(target, outside[name] ?? "");
				const link = join(ws.paths.learnedDir, name);
				rmSync(link, { force: true });
				symlinkSync(target, link);
				let result: unknown = null;
				let message = "";
				try {
					result = ws.loadLearned();
				} catch (error) {
					message = error instanceof Error ? error.message : String(error);
				}
				expect(message).toMatch(/leads out of/);
				expect(message).not.toContain(SECRET);
				expect(JSON.stringify(result)).not.toContain(SECRET);
			} finally {
				ws.close();
			}
		});
	}

	test("a link that stays inside the folder still reads", () => {
		const ws = initWorkspace(dir, book);
		try {
			ws.saveLearned({ glossary, styleGuide: "Guide." }, 1);
			const copy = join(ws.paths.root, "guide-copy.md");
			writeFileSync(copy, "Linked guide.");
			rmSync(ws.paths.styleGuide);
			symlinkSync(copy, ws.paths.styleGuide);
			expect(ws.loadLearned()?.styleGuide).toBe("Linked guide.");
		} finally {
			ws.close();
		}
	});
});

test("U44: a learned file that is not valid JSON throws a sentence naming the file and quoting nothing", () => {
	const ws = initWorkspace(dir, book);
	try {
		ws.saveLearned({ glossary, voices: [] }, 1);
		for (const [path, name] of [
			[ws.paths.glossary, "learned/glossary.json"],
			[ws.paths.voices, "learned/voices.json"],
		] as const) {
			const good = readFileSync(path, "utf8");
			writeFileSync(path, '{"secret term": 青云宗');
			expect(() => ws.loadLearned()).toThrow(
				`${name} in the novel folder is not valid JSON. Fix it by hand, or run learn again to write it.`,
			);
			writeFileSync(path, good);
		}
	} finally {
		ws.close();
	}
});

test("U29: a save at the same generation between the two stamp reads makes the bundle stale", () => {
	const ws = initWorkspace(dir, book);
	try {
		ws.saveLearned({ glossary }, 1);
		expect(ws.store.getMeta("learned_generation")).toMatch(/^1 \S+$/);
		let saved = false;
		// Saves again, at the same generation, right after the first stamp read.
		const racing = {
			getMeta: (key: string) => {
				const value = ws.store.getMeta(key);
				if (!saved) {
					saved = true;
					ws.saveLearned({ glossary: { ...glossary, entries: [] } }, 1);
				}
				return value;
			},
		};
		expect(readLearned(ws.paths, racing)?.generation).toBeNull();
		expect(ws.loadLearned()?.generation).toBe(1);
	} finally {
		ws.close();
	}
});

test("a bare schema 4 stamp still reads as its generation", () => {
	const ws = initWorkspace(dir, book);
	try {
		ws.saveLearned({ glossary }, 3);
		ws.store.setMeta("learned_generation", "3");
		expect(ws.loadLearned()?.generation).toBe(3);
	} finally {
		ws.close();
	}
});

test("novelRevision changes with a store write and a learned file, and opens no database", () => {
	const ws = initWorkspace(dir, book);
	try {
		const first = novelRevision(dir);
		expect(novelRevision(dir)).toBe(first);
		ws.store.setMeta("note", "x");
		const second = novelRevision(dir);
		expect(second).not.toBe(first);
		writeFileSync(ws.paths.styleGuide, "Changed.");
		expect(novelRevision(dir)).not.toBe(second);
	} finally {
		ws.close();
	}
	const empty = join(dir, "..", "nothing-here");
	mkdirSync(empty);
	novelRevision(empty);
	expect(existsSync(join(empty, "tsuzuki.db"))).toBe(false);
});

test("U40: novelRevision reports a link's own metadata, never its target's", () => {
	const ws = initWorkspace(dir, book);
	try {
		const outside = join(dir, "..", "outside.md");
		writeFileSync(outside, "Outside.");
		rmSync(ws.paths.styleGuide, { force: true });
		symlinkSync(outside, ws.paths.styleGuide);
		const before = novelRevision(dir);
		writeFileSync(outside, "Outside, and longer than it was.");
		expect(novelRevision(dir)).toBe(before);
	} finally {
		ws.close();
	}
});

test("Fable F7: an open without the lock never upgrades an older database; a locked open does", () => {
	initWorkspace(dir, book).close();
	const db = new Database(join(dir, "tsuzuki.db"));
	db.run("DROP TABLE IF EXISTS managed_files");
	db.run("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
	db.close();
	const version = () => {
		const read = new Database(join(dir, "tsuzuki.db"), { readonly: true });
		try {
			return read.query("SELECT value FROM meta WHERE key = 'schema_version'").get();
		} finally {
			read.close();
		}
	};

	expect(() => openWorkspace(dir)).toThrow(/older Tsuzuki.*once to upgrade it/);
	expect(version()).toEqual({ value: "5" });

	const locked = openWorkspace(dir, { exclusive: "test" });
	// An upgraded novel has recorded no file, so cleanup leaves every old one alone.
	expect(locked.store.managedFiles()).toEqual([]);
	locked.close();
	expect(version()).not.toEqual({ value: "5" });
	openWorkspace(dir).close();
});

test("U72: an open without the lock leaves a delete-journal database's bytes as they were", () => {
	initWorkspace(dir, book).close();
	const path = join(dir, "tsuzuki.db");
	const db = new Database(path);
	db.run("PRAGMA journal_mode = DELETE");
	db.close();
	const bytes = () => createHash("sha256").update(readFileSync(path)).digest("hex");
	const mode = () => {
		const read = new Database(path, { readonly: true });
		try {
			return read.query("PRAGMA journal_mode").get();
		} finally {
			read.close();
		}
	};
	const before = bytes();
	openWorkspace(dir).close();
	expect(bytes()).toBe(before);
	expect(mode()).toEqual({ journal_mode: "delete" });
	// The locked, writing open turns WAL on.
	openWorkspace(dir, { exclusive: "test" }).close();
	expect(mode()).toEqual({ journal_mode: "wal" });
});

test("an open without the lock refuses a write, and a locked open makes it", () => {
	initWorkspace(dir, book).close();
	const read = openWorkspace(dir);
	try {
		expect(() => read.store.setMeta("learn:reply:x", "1")).toThrow(/readonly/);
	} finally {
		read.close();
	}
	const locked = openWorkspace(dir, { exclusive: "test" });
	try {
		locked.store.setMeta("learn:reply:x", "1");
	} finally {
		locked.close();
	}
	const again = openWorkspace(dir);
	try {
		expect(again.store.getMeta("learn:reply:x")).toBe("1");
	} finally {
		again.close();
	}
});
