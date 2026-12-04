import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createNovel, epubState, exportBook, lockStatus } from "../../../src/app/index.ts";
import type { Workspace } from "../../../src/core/store.ts";
import { ZERO_USAGE } from "../../../src/core/types.ts";
import type { EngineProvider } from "../../../src/engines/engine.ts";
import { createFakeEngine } from "../../../src/engines/fake.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import {
	fakeEngines,
	HUMAN,
	makeFixtures,
	prepareNovel,
	RAW,
	reply,
	tsuzuki,
} from "../../../tests/e2e/helpers.ts";
import type { NovelEvent } from "../shared/events.ts";
import { decodeImportReply } from "../shared/imports.ts";
import { novelDir } from "./library.ts";
import { createRunManager, type RunManager } from "./runs.ts";
import { createTasks, type Settings } from "./tasks.ts";
import { alignmentView, importTitles } from "./views.ts";

const NOVEL = "novel"; // the folder makeFixtures puts the novel in, inside its temp root

let managers: RunManager[] = [];
let cleanups: (() => void)[] = [];
afterEach(async () => {
	await Promise.all(managers.map((runs) => runs.shutdown("abort")));
	for (const cleanup of cleanups.reverse()) cleanup();
	managers = [];
	cleanups = [];
});

/** A manager and the tasks over library `root`, with every event recorded. */
function over(root: string, engines: EngineProvider = fakeEngines("zh").engines) {
	const runs = createRunManager({
		novelDir: (id) => novelDir(id, root),
		engines: () => engines,
	});
	managers.push(runs);
	const events: NovelEvent[] = [];
	runs.subscribe(NOVEL, (event) => events.push(event));
	const tasks = createTasks({ runs, novelDir: (id) => novelDir(id, root), engines: () => engines });
	return { runs, tasks, events };
}

/** The zh fixture folders and a fresh novel folder next to them, nothing imported yet. */
async function emptyNovel() {
	const fixtures = await makeFixtures("zh");
	cleanups.push(fixtures.cleanup);
	createNovel(fixtures.novel, { title: null, author: null, lang: "zh", provider: "claude" });
	return fixtures;
}

/** A zh novel taken through prepass. */
async function preparedNovel() {
	const fixtures = await prepareNovel("zh", fakeEngines("zh").engines);
	cleanups.push(fixtures.cleanup);
	return fixtures;
}

/** Every file of a fixture folder, as the browser sends a folder pick ("raw/1.txt"). */
const folderFiles = (root: string, side: string) =>
	readdirSync(join(root, side)).map(
		(name) => new File([readFileSync(join(root, side, name))], `${side}/${name}`),
	);

function read<T>(dir: string, view: (workspace: Workspace) => T): T {
	const workspace = openWorkspace(dir);
	try {
		return view(workspace);
	} finally {
		workspace.close();
	}
}

/** Resolves once `ready` holds, checking every 20 ms for up to 5 s. */
async function waitFor(ready: () => boolean): Promise<void> {
	for (let i = 0; i < 250 && !ready(); i++) await Bun.sleep(20);
	if (!ready()) throw new Error("timed out");
}

const ends = (events: NovelEvent[]) =>
	events.flatMap((event) => (event.type === "end" ? [event.end] : []));

const settingsOf = (dir: string): Settings =>
	read(dir, ({ config }) => ({
		translate: config.translate,
		cheap: config.cheap,
		fallback: config.fallback,
		budgetUsd: config.budgetUsd,
		concurrency: config.concurrency,
	}));

describe("import by upload", () => {
	test("an upload of the fixture folders imports every chapter and lists what was left out", async () => {
		const { root, novel } = await emptyNovel();
		const { tasks, events } = over(root);
		const raw = [...folderFiles(root, "raw"), new File(["%PDF"], "raw/notes.pdf")];
		const sides = await tasks.importUploads(NOVEL, {
			raw,
			human: folderFiles(root, "human"),
			minChars: null,
		});
		expect(sides.map((s) => [s.side, s.chapters])).toEqual([
			["raw", RAW],
			["human", HUMAN],
		]);
		expect(sides[0]?.first).toBe(1);
		expect(sides[0]?.last).toBe(RAW);
		expect(sides[0]?.skipped.map((s) => s.sourceRef)).toEqual(["notes.pdf"]);
		expect(sides[0]).not.toHaveProperty("path");
		expect(read(novel, ({ store }) => store.chapterCount("raw"))).toBe(RAW);
		expect(readdirSync(join(novel, "imports")).sort()).toEqual(["human", "raw"]);
		expect(ends(events).map((end) => [end.command, end.outcome])).toEqual([["import", "done"]]);
		expect(lockStatus(novel)).toBeNull();
		// What the route answers reads back on the browser side.
		expect(decodeImportReply(JSON.parse(JSON.stringify({ ok: true, sides })))).toEqual({
			ok: true,
			sides,
		});
	});

	test("U24, U39: the reply names no title; the receipt's lookup withholds a blocked one", async () => {
		const { root, novel } = await emptyNovel();
		const { tasks } = over(root);
		const upload = () =>
			tasks.importUploads(NOVEL, { raw: folderFiles(root, "raw"), human: [], minChars: null });
		await upload();
		// The last raw chapter's content check finds minors: its text is recorded as blocked.
		const workspace = openWorkspace(novel, { exclusive: "test" });
		try {
			workspace.store.saveNotes({
				rawIndex: RAW,
				summary: "",
				terms: [],
				contentFlags: {
					sexualContent: "explicit",
					minorsInSexualContent: true,
					checkRefused: false,
				},
				model: "claude-haiku-5-5",
				generation: workspace.store.clearance(),
				promptHash: null,
			});
		} finally {
			workspace.close();
		}
		const sides = await upload();
		expect(sides).toMatchObject([{ side: "raw", chapters: RAW, first: 1, last: RAW }]);
		const reply = JSON.stringify({ ok: true, sides });
		expect(reply).not.toContain("第");
		expect(decodeImportReply(JSON.parse(reply))).toEqual({ ok: true, sides });
		const refs = [
			{ side: "raw", index: 1 },
			{ side: "raw", index: RAW },
		] as const;
		expect(read(novel, (workspace) => importTitles(workspace, [...refs]))).toEqual([
			{ side: "raw", index: 1, title: "第1章" },
			{ side: "raw", index: RAW, title: null },
		]);
	});

	test("a bad upload is refused before the lock is taken", async () => {
		const { root } = await emptyNovel();
		const { tasks, events } = over(root);
		const none = { raw: [], human: [], minChars: null };
		await expect(tasks.importUploads(NOVEL, none)).rejects.toThrow(/Choose files/);
		const twice = { ...none, raw: [new File(["a"], "a/1.txt"), new File(["b"], "b/1.txt")] };
		await expect(tasks.importUploads(NOVEL, twice)).rejects.toThrow(/same name/);
		expect(ends(events)).toEqual([]);
	});

	test("files with no chapters are refused in plain words and the novel is unchanged", async () => {
		const { root, novel } = await emptyNovel();
		const { tasks } = over(root);
		const empty = { raw: [new File(["   "], "1.txt")], human: [], minChars: null };
		const error = await tasks.importUploads(NOVEL, empty).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).toContain("No chapters were found in the files for the raw novel");
		expect(String(error)).not.toContain("--min-chars");
		expect(read(novel, ({ store }) => store.chapterCount("raw"))).toBe(0);
	});

	test("U38: an upload that changes a raw chapter removes every file holding text set aside", async () => {
		const { root, novel } = await preparedNovel();
		const engines = fakeEngines("zh").engines;
		for (const args of [["eval"], ["translate"], ["export"]]) {
			expect((await tsuzuki([...args, "-C", novel], engines)).code).toBe(0);
		}
		// The chapter files, the EPUB, and the eval run's markdown copy and side files.
		const ownerFiles = () =>
			read(novel, ({ paths }) => [
				...readdirSync(paths.chaptersDir),
				...(existsSync(paths.epub) ? ["book.epub"] : []),
				...readdirSync(paths.evalDir, { recursive: true, encoding: "utf8" }).filter((name) =>
					name.endsWith(".md"),
				),
			]);
		const before = ownerFiles();
		expect(before).toContain("book.epub");
		expect(before.some((name) => /^\d+\.md$/.test(name))).toBe(true);
		expect(before.some((name) => /^report-\d+\.md$/.test(name))).toBe(true);
		expect(before.some((name) => /^\d+\/\d+\.md$/.test(name))).toBe(true);

		writeFileSync(join(root, "raw", "11.txt"), "第十一章\n\n新的文字。");
		const { tasks } = over(root, engines);
		await tasks.importUploads(NOVEL, { raw: folderFiles(root, "raw"), human: [], minChars: null });
		expect(ownerFiles()).toEqual([]);
	});
});

describe("settings", () => {
	test("saves models, budget and chapters at once to tsuzuki.json", async () => {
		const { root, novel } = await emptyNovel();
		const { tasks } = over(root);
		const next = { ...settingsOf(novel), budgetUsd: 12.5, concurrency: 2, fallback: null };
		const result: Settings = await tasks.saveSettings(NOVEL, next);
		expect(result).toEqual(next);
		const saved = JSON.parse(readFileSync(join(novel, "tsuzuki.json"), "utf8"));
		expect(saved.budgetUsd).toBe(12.5);
		expect(saved.concurrency).toBe(2);
		expect(saved.fallback).toBeNull();
		expect(saved.holdout).toBe(8); // the parts the page does not edit are kept
	});

	test("an unpriced model is refused with the config's sentence and the file is left alone", async () => {
		const { root, novel } = await emptyNovel();
		const { tasks } = over(root);
		const before = readFileSync(join(novel, "tsuzuki.json"), "utf8");
		const current = settingsOf(novel);
		const next = { ...current, translate: { ...current.translate, model: "made-up-model" } };
		await expect(tasks.saveSettings(NOVEL, next)).rejects.toThrow(
			'Invalid tsuzuki.json: translate.model "made-up-model" is not a model in the price table',
		);
		expect(readFileSync(join(novel, "tsuzuki.json"), "utf8")).toBe(before);
		expect(lockStatus(novel)).toBeNull();
	});

	test("saving during a run is refused", async () => {
		const { root, novel } = await preparedNovel();
		const slow = createFakeEngine({ delayMs: 200, respond: (r) => reply("zh", r) });
		const { runs, tasks } = over(root, () => ({ kind: "ready", engine: slow }));
		await runs.start(NOVEL, {
			command: "translate",
			range: null,
			limit: null,
			retryFlagged: false,
			retryRefused: false,
			run: { concurrency: 1 },
		});
		const next = { ...settingsOf(novel), budgetUsd: 1 };
		await expect(tasks.saveSettings(NOVEL, next)).rejects.toThrow(
			"A translate run is already going for this novel.",
		);
	});
});

describe("export", () => {
	let root = "";
	let novel = "";
	let cleanup = () => {};
	beforeAll(async () => {
		({ root, novel, cleanup } = await prepareNovel("zh", fakeEngines("zh").engines));
		const translated = await tsuzuki(["translate", "-C", novel], fakeEngines("zh").engines);
		if (translated.code !== 0) throw new Error(`translate: ${translated.stderr}`);
		rmSync(
			read(novel, ({ paths }) => paths.epub),
			{ force: true },
		);
	});
	afterAll(() => cleanup());

	test("builds the EPUB and remembers a changed choice, each build a locked task", async () => {
		const { tasks, events } = over(root);
		const epub = read(novel, ({ paths }) => paths.epub);
		const machineOnly = await tasks.buildEpub(NOVEL, false);
		expect(readFileSync(epub).subarray(0, 2).toString()).toBe("PK");
		const withHuman = await tasks.buildEpub(NOVEL, true);
		expect(withHuman.chapters).toBe(machineOnly.chapters + HUMAN);
		expect(read(novel, ({ config }) => config.export.withHuman)).toBe(true);
		expect(ends(events).map((end) => [end.command, end.outcome])).toEqual([
			["export", "done"],
			["export", "done"],
		]);
		expect(lockStatus(novel)).toBeNull();
	});

	test("Build takes the novel's lock, as tsuzuki export does: refused while a terminal command holds it", async () => {
		const { tasks } = over(root);
		const remembered = read(novel, ({ config }) => config.export.withHuman);
		const terminal = openWorkspace(novel, { exclusive: "translate" });
		try {
			await expect(tasks.buildEpub(NOVEL, remembered)).rejects.toThrow(
				"Another tsuzuki command (translate",
			);
		} finally {
			terminal.close();
		}
		expect((await tasks.buildEpub(NOVEL, remembered)).chapters).toBeGreaterThan(0);
	});

	test("a second Build press while one builds is refused in plain words; the first finishes", async () => {
		const { tasks } = over(root);
		const remembered = read(novel, ({ config }) => config.export.withHuman);
		const [first, second] = await Promise.allSettled([
			tasks.buildEpub(NOVEL, remembered),
			tasks.buildEpub(NOVEL, remembered),
		]);
		expect(first.status).toBe("fulfilled");
		expect(second.status === "rejected" && String(second.reason)).toContain(
			"Tsuzuki is still busy with export on this novel.",
		);
		const epub = read(novel, ({ paths }) => paths.epub);
		expect(read(novel, (w) => epubState(w).kind)).toBe("valid");
		expect(readdirSync(dirname(epub)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	test("Build during a run is refused with the run's sentence; the run rebuilds the EPUB itself", async () => {
		const { root: other, novel: dir } = await preparedNovel();
		const slow = createFakeEngine({ delayMs: 200, respond: (r) => reply("zh", r) });
		const { runs, tasks } = over(other, () => ({ kind: "ready", engine: slow }));
		await runs.start(NOVEL, {
			command: "translate",
			range: null,
			limit: 2,
			retryFlagged: false,
			retryRefused: false,
			run: { concurrency: 1 },
		});
		await waitFor(() => read(dir, ({ store }) => store.listTranslations("translate").length > 0));
		await expect(tasks.buildEpub(NOVEL, false)).rejects.toThrow(
			"A translate run is already going for this novel.",
		);
		await waitFor(() => runs.activity(NOVEL) === null);
		expect(read(dir, (w) => epubState(w).kind)).toBe("valid");
	});

	test("with nothing translated there is no book to build", async () => {
		const { root: other } = await emptyNovel();
		const { tasks } = over(other);
		await expect(tasks.buildEpub(NOVEL, false)).rejects.toThrow("Nothing is translated yet");
	});
});

describe("alignment", () => {
	test("a fix set by hand is saved and shows in the alignment view", async () => {
		const { root, novel } = await preparedNovel();
		const { tasks } = over(root);
		const fix = { raw: { from: 1, to: 2 }, human: { from: 1, to: 2 } };
		const saved = await tasks.saveAlignment(NOVEL, { overrides: [fix], reset: false });
		const group = read(novel, alignmentView).groups.find((g) => g.raw?.from === 1);
		expect(group).toMatchObject({ ...fix, method: "manual" });
		expect(saved.groups.find((g) => g.raw?.from === 1)?.method).toBe("manual");
	});

	test("before both sides are imported it says so in plain words", async () => {
		const { root } = await emptyNovel();
		const { tasks } = over(root);
		const input = { overrides: [], reset: false };
		await expect(tasks.saveAlignment(NOVEL, input)).rejects.toThrow(
			"Import both the raw novel and the fan translation first.",
		);
	});

	test("Fable 4: the paid pair check is a run, with live spend, Pause and Stop", async () => {
		const { root, novel } = await preparedNovel();
		const slow = createFakeEngine({ delayMs: 2000, respond: (r) => reply("zh", r) });
		const { runs, events } = over(root, () => ({ kind: "ready", engine: slow }));
		await runs.start(NOVEL, { command: "align", overrides: [], reset: false });
		const deadline = Date.now() + 5000;
		while (slow.inFlight() === 0 && Date.now() < deadline) await Bun.sleep(5);
		const activity = runs.activity(NOVEL);
		expect(activity).toMatchObject({ kind: "run", command: "align" });
		if (activity?.kind !== "run") throw new Error("no run");
		expect(activity.snapshot.spentUsd).toBeGreaterThanOrEqual(0);
		runs.control(NOVEL, { kind: "run", runId: activity.runId }, { action: "pause" });
		runs.control(NOVEL, { kind: "run", runId: activity.runId }, { action: "stop" });
		await waitFor(() => runs.activity(NOVEL) === null);
		expect(ends(events).map((end) => [end.command, end.outcome])).toEqual([["align", "stopped"]]);
		// The pairing is saved, and the run row is closed.
		expect(read(novel, alignmentView).pairs).toBeGreaterThan(0);
		const lastRun = read(novel, ({ store }) => store.listRuns().at(-1));
		expect(lastRun?.command).toBe("align");
		expect(lastRun?.outcome).not.toBeNull();
		expect(lockStatus(novel)).toBeNull();
	});
});

// The two server routes, through the production build (skipped without one, like serve.test.ts).
const built = existsSync(join(import.meta.dir, "../../dist/server/server.js"));
describe.skipIf(!built)("upload and download routes", () => {
	let base = "";
	let stop = async () => {};
	let root = "";
	let novel = "";

	beforeAll(async () => {
		const { serve } = await import("../../server.ts");
		const fixtures = await makeFixtures("zh");
		({ root, novel } = fixtures);
		createNovel(novel, { title: null, author: null, lang: "zh", provider: "claude" });
		const server = await serve({ port: 0, novels: root, engines: () => fakeEngines("zh").engines });
		base = server.url;
		stop = async () => {
			await globalThis.tsuzukiRunManager?.shutdown("abort");
			await server.stop();
			globalThis.tsuzukiRunManager = undefined;
			globalThis.tsuzukiUiRuntime = undefined; // later test files rebuild it from the environment
			fixtures.cleanup();
		};
	});
	afterAll(() => stop());

	const upload = (form: FormData, origin: string | null = base) =>
		fetch(`${base}/api/novels/${NOVEL}/import`, {
			method: "POST",
			body: form,
			headers: origin === null ? {} : { origin },
		});

	test("an upload imports both sides and answers what the browser can read", async () => {
		const form = new FormData();
		for (const file of folderFiles(root, "raw")) form.append("raw", file);
		for (const file of folderFiles(root, "human")) form.append("human", file);
		form.append("minChars", "200");
		const response = await upload(form);
		expect(response.status).toBe(200);
		const body = decodeImportReply(await response.json());
		expect(body.ok && body.sides.map((s) => s.chapters)).toEqual([RAW, HUMAN]);
	});

	test("a refused upload answers 400 with a sentence; a POST without Origin is refused", async () => {
		const form = new FormData();
		form.append("raw", new File(["x"], "cover.pdf"));
		const response = await upload(form);
		expect(response.status).toBe(400);
		const body = decodeImportReply(await response.json());
		expect(body.ok ? "" : body.error).toContain("None of the files for the raw novel");
		expect((await upload(form, null)).status).toBe(403);
		expect((await upload(form, "http://evil.example")).status).toBe(403);
	});

	test("the EPUB download is 404 before the first build, 409 without a current stamp, and a ZIP after a build", async () => {
		const url = `${base}/api/novels/${NOVEL}/epub`;
		expect((await fetch(url)).status).toBe(404);
		expect((await fetch(`${base}/api/novels/nope/epub`)).status).toBe(404);
		// A file no build of this generation vouches for is refused.
		const epub = read(novel, ({ paths }) => paths.epub);
		mkdirSync(dirname(epub), { recursive: true });
		writeFileSync(epub, "PK\u0003\u0004 not really a book");
		const unstamped = await fetch(url);
		expect(unstamped.status).toBe(409);
		expect(await unstamped.text()).toContain("Build it again to download it.");
		// A real build (one placeholder, for a chapter a provider declined) stamps it.
		const workspace = openWorkspace(novel, { exclusive: "export" });
		try {
			const { store } = workspace;
			store.saveTranslation(
				{
					rawIndex: 1,
					purpose: "translate",
					runId: store.startRun("translate"),
					engine: "claude-api",
					model: "claude-sonnet-5-5",
					requested: workspace.config.translate,
					attempts: 1,
					usage: ZERO_USAGE,
					costUsd: 0,
					costIsEstimate: false,
					createdAt: new Date().toISOString(),
					generation: store.clearance(),
					status: "refused",
					refusedBy: ["claude-api"],
					unasked: [],
					detail: "declined",
				},
				[],
			);
			// That file is not one Tsuzuki wrote, so a build refuses to write over it.
			await expect(exportBook(workspace, { withHuman: false, epubPath: null })).rejects.toThrow(
				"so it will not write over it",
			);
			rmSync(epub);
			await exportBook(workspace, { withHuman: false, epubPath: null });
		} finally {
			workspace.close();
		}
		const response = await fetch(url);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/epub+zip");
		expect(response.headers.get("content-disposition")).toStartWith("attachment;");
		expect((await response.text()).startsWith("PK")).toBe(true);
	});
});
