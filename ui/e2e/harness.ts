// The browser-test harness: the production build served in this process on a
// free port, over a temp library, with scripted fake engines (a delay and a
// cost per call, no key, no network), and a headless Chrome page on it.
// Runs go through the bundle's own run manager, so they run the bundle's code
// as `tsuzuki ui` does.
// Browser tests (`*.e2e.ts`) need `bun run build:ui` and, once,
// `bunx playwright-core install chromium-headless-shell`.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import {
	alignNovel,
	createNovel,
	importSides,
	prepareRun,
	type RunRequest,
} from "../../src/app/index.ts";
import type { EngineId } from "../../src/core/types.ts";
import type { EngineProvider, EngineRequest } from "../../src/engines/engine.ts";
import { createFakeEngine, type FakeEngine } from "../../src/engines/fake.ts";
import {
	NOTES_SCHEMA,
	SAME_SCHEMA,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "../../src/knowledge/index.ts";
import { openWorkspace } from "../../src/store/index.ts";
import { BOOKS, HOLDOUT, HUMAN, reply } from "../../tests/e2e/helpers.ts";
import { loadBuild, type RunningServer, serve } from "../server.ts";
import { novelIds } from "../src/server/library.ts";
import type { RunManager } from "../src/server/runs.ts";

/** Raw chapters in a harness novel: the fan-translated ones plus twenty to translate. */
export const HARNESS_RAW = HUMAN + 20;

/** How far `makeNovel` takes a novel, in pipeline order. */
export const STAGES = [
	"created",
	"imported",
	"aligned",
	"learned",
	"prepassed",
	"translated",
] as const;

/** A pipeline stage a fixture novel can be built up to. */
export type Stage = (typeof STAGES)[number];

/** What `startApp` returns: the server, the page, the engine's call log and the helpers. */
export type App = {
	/** `http://127.0.0.1:<port>`. */
	url: string;
	library: string;
	page: Page;
	browser: Browser;
	/** The engine the server runs on (unless `realEngines`); its `calls` are every request it got. */
	fake: FakeEngine;
	/** The server's run manager: the bundle's, kept on globalThis. */
	runs: RunManager;
	/** Page errors and console errors seen so far. A clean test leaves this empty. */
	errors: string[];
	/** Builds novel `id` in the library up to `stage`, through src/app with an instant fake engine. */
	makeNovel(stage: Stage, id?: string, title?: string): Promise<string>;
	/** Stops what runs, closes the browser and the server, and removes the library. */
	close(): Promise<void>;
};

/** What `startApp` can change. */
export type AppOptions = {
	/** Milliseconds each engine call takes (default 200), so a run can be watched and steered. */
	delayMs?: number;
	/**
	 * The id the server's engine reports (default `claude-api`). `claude-plan`
	 * prices every call by estimate, so amounts show with `~`.
	 */
	engineId?: EngineId;
	/**
	 * Serve the bundle's own engines (`createEngine` on process.env) instead of
	 * the fake, as `tsuzuki ui` does. A test points them at a mock provider.
	 */
	realEngines?: boolean;
	/** Engines the server reports as unavailable (no key), so a test can see how the panel says so. */
	unavailable?: EngineId[];
};

// The zh test book with HARNESS_RAW raw chapters, as two fixture folders.
function writeFixtures(root: string): { raw: string; human: string } {
	const book = BOOKS.zh;
	const raw = join(root, "raw");
	const human = join(root, "human");
	mkdirSync(raw);
	mkdirSync(human);
	for (let n = 1; n <= HARNESS_RAW; n++) {
		writeFileSync(join(raw, `${n}.txt`), [book.title(n), ...book.raw(n)].join("\n\n"));
	}
	for (let n = 1; n <= HUMAN; n++) {
		writeFileSync(join(human, `${n}.txt`), [`Chapter ${n}`, ...book.human(n)].join("\n\n"));
	}
	return { raw, human };
}

// Runs one step to its end on an open workspace; anything but `finished` is a broken fixture.
async function runStep(
	workspace: Parameters<typeof prepareRun>[0],
	engines: EngineProvider,
	request: RunRequest,
) {
	const { outcome } = await prepareRun(workspace, engines, request).run({
		endOnPause: () => true,
		warn: () => {},
	});
	if (outcome.kind !== "finished") throw new Error(`${request.command} ended ${outcome.kind}`);
}

const TRANSLATE: RunRequest = {
	command: "translate",
	range: null,
	limit: null,
	retryFlagged: false,
	retryRefused: false,
	run: {},
};

/** Waits until `check` is true, polling every 20 ms. */
export async function until(check: () => boolean, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await Bun.sleep(20);
	}
}

const SCHEMAS = [NOTES_SCHEMA, SAME_SCHEMA, STYLE_SCHEMA, TERMS_SCHEMA, VOICES_SCHEMA];

/**
 * `reply` for requests from the built server. The server bundle inlines its
 * own copies of the schema objects, so `reply`'s identity checks miss them;
 * a schema equal in content is swapped for the source module's object first.
 */
function replyZh(request: EngineRequest) {
	const text = JSON.stringify(request.json);
	const json = SCHEMAS.find((schema) => JSON.stringify(schema) === text) ?? request.json;
	return reply("zh", { ...request, json });
}

/**
 * Starts the built UI on a free port over a new temp library, with fake
 * engines that answer the zh test book, and opens a 1280 px Chrome page.
 */
export async function startApp(options: AppOptions = {}): Promise<App> {
	const library = mkdtempSync(join(tmpdir(), "tsuzuki-ui-e2e-"));
	const fixtures = writeFixtures(mkdtempSync(join(tmpdir(), "tsuzuki-ui-fixtures-")));
	const fake = createFakeEngine({
		id: options.engineId ?? "claude-api",
		delayMs: options.delayMs ?? 200,
		respond: replyZh,
	});
	const unavailable = options.unavailable ?? [];
	const engines: EngineProvider = (id) =>
		unavailable.includes(id)
			? { kind: "unavailable", id, reason: "no key" }
			: { kind: "ready", engine: fake };
	const instant: EngineProvider = (() => {
		const engine = createFakeEngine({ respond: (r) => reply("zh", r) });
		return () => ({ kind: "ready", engine });
	})();

	const server: RunningServer = await serve({
		port: 0,
		novels: library,
		...(!options.realEngines && { engines: () => engines }),
	});
	const runs = (await loadBuild()).manager();
	const browser = await chromium.launch();
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});

	async function makeNovel(stage: Stage, id = "test-novel", title = "Test novel") {
		const dir = join(library, id);
		createNovel(dir, { title, author: null, lang: "zh", provider: "claude" });
		const reached = (at: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(at);
		const workspace = openWorkspace(dir, { exclusive: "test harness" });
		try {
			if (reached("imported")) await importSides(workspace, fixtures);
			if (reached("aligned")) {
				await alignNovel(workspace, { overrides: [], reset: false });
			}
			if (reached("learned"))
				await runStep(workspace, instant, { command: "learn", holdout: HOLDOUT });
			if (reached("prepassed"))
				await runStep(workspace, instant, { command: "prepass", range: null });
			if (reached("translated")) await runStep(workspace, instant, TRANSLATE);
		} finally {
			workspace.close();
		}
		return id;
	}

	async function close() {
		// Stop rather than shut the manager down: it lives on globalThis for the next test file.
		for (const id of novelIds(library)) {
			const activity = runs.activity(id);
			if (activity?.kind === "run") {
				runs.control(id, { kind: "run", runId: activity.runId }, { action: "stop" });
			}
			await until(() => runs.activity(id) === null);
		}
		await browser.close();
		await server.stop();
		globalThis.tsuzukiUiRuntime = undefined;
		rmSync(library, { recursive: true, force: true });
		rmSync(join(fixtures.raw, ".."), { recursive: true, force: true });
	}

	return { url: server.url, library, page, browser, fake, runs, errors, makeNovel, close };
}
