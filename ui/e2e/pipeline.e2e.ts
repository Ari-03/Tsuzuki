// The pipeline page in a real browser (DESIGN sections 9 and 10; P10): the
// step marked next at each stage, the translate dialog's plan, starting
// learn, prepass and translate from the page, the clearance card after a
// scripted refusal naming minors, through its three steps, and chapters that
// need attention once nothing is pending (Fable 5).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { exportNovel, prepareRun } from "../../src/app/index.ts";
import { type Translation, ZERO_USAGE } from "../../src/core/types.ts";
import type { EngineProvider } from "../../src/engines/engine.ts";
import { createFakeEngine } from "../../src/engines/fake.ts";
import { openWorkspace } from "../../src/store/index.ts";
import { reply } from "../../tests/e2e/helpers.ts";
import { configureRuntime, runtime } from "../src/server/runtime.ts";
import { planChangedText } from "../src/shared/words-pipeline.ts";
import { type App, HARNESS_RAW, type Stage, startApp } from "./harness.ts";

/** Raw chapters after the fan translation: what a harness novel has to translate. */
const TO_TRANSLATE = HARNESS_RAW - 10;

let app: App;
beforeAll(async () => {
	app = await startApp({ delayMs: 120 });
});
afterAll(async () => {
	await app?.close();
});

/**
 * Translates raw chapters `from` to `to` of novel `id` the way a terminal
 * command would: on its own connection, holding the lock, with an instant engine.
 */
async function translateElsewhere(id: string, from: number, to = from) {
	const engine = createFakeEngine({ respond: (request) => reply("zh", request) });
	const workspace = openWorkspace(join(app.library, id), { exclusive: "translate" });
	try {
		const run = prepareRun(workspace, () => ({ kind: "ready", engine }), {
			command: "translate",
			range: { from, to },
			limit: null,
			retryFlagged: false,
			retryRefused: false,
			run: {},
		});
		const { outcome } = await run.run({ endOnPause: () => true, warn: () => {} });
		if (outcome.kind !== "finished") throw new Error(`translate ended ${outcome.kind}`);
	} finally {
		workspace.close();
	}
}

/** One step's row on the pipeline page, by its name. */
const row = (page: Page, name: string) => page.getByRole("listitem", { name, exact: true });

async function open(id: string) {
	const { page } = app;
	await page.goto(`${app.url}/n/${id}`);
	// Buttons work once React has taken over the server's HTML.
	await page.locator('section[data-hydrated="true"]').waitFor();
	return page;
}

/** Waits until the step's row shows `state` (Done, Next, ...). */
async function stepIs(page: Page, name: string, state: string, timeout = 30_000) {
	await row(page, name).getByText(state, { exact: true }).waitFor({ timeout });
}

/** Opens the dialog behind `button`, starts it with `start` and waits until the step is done. */
async function runFromPage(page: Page, button: string, start: string, step: string) {
	await page.getByRole("button", { name: button }).first().click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: start }).click();
	await dialog.waitFor({ state: "hidden" });
	await stepIs(page, step, "Done");
}

describe("pipeline page", () => {
	test("on a novel at each stage, exactly one step is marked next, and it is the right one", async () => {
		const stages: [Stage, string][] = [
			["created", "Import"],
			["imported", "Align"],
			["aligned", "Learn"],
			["learned", "Prepass"],
			["prepassed", "Eval"],
		];
		for (const [stage, next] of stages) {
			const page = await open(await app.makeNovel(stage, `stage-${stage}`));
			const marked = page.locator('li[aria-current="step"]');
			expect(await marked.count()).toBe(1);
			expect(await marked.getAttribute("aria-label")).toBe(next);
			await row(page, next).getByText("Next", { exact: true }).waitFor();
		}
		const finished = await open(await app.makeNovel("translated", "stage-translated"));
		expect(await finished.locator('li[aria-current="step"]').count()).toBe(0);
		await finished.getByText(/^Every step is done\./).waitFor();
		// Translate waits for learn, and says so; eval never blocks it.
		const page = await open("stage-aligned");
		const translate = row(page, "Translate").getByRole("button", { name: "Translate…" });
		expect(await translate.isDisabled()).toBe(true);
		await row(page, "Translate").getByText("Available once Learn is done.").waitFor();
		const ready = await open("stage-prepassed");
		expect(await row(ready, "Translate").getByRole("button").isDisabled()).toBe(false);
		expect(app.errors).toEqual([]);
	});

	test("the translate dialog shows the job count, the estimate and the no-budget warning; Cancel spends nothing", async () => {
		const page = await open(await app.makeNovel("prepassed", "dialog"));
		const calls = app.fake.calls.length;
		await page.getByRole("button", { name: "Translate…" }).click();
		const dialog = page.getByRole("dialog", { name: "Translate" });
		await dialog
			.getByText(new RegExp(`^Sends ${TO_TRANSLATE} chapters, estimated \\$[\\d.]+\\.`))
			.waitFor();
		await dialog.getByText("No budget: this run can spend without a cap.").waitFor();

		// A smaller range is planned again.
		await dialog.getByLabel("at most").fill("3");
		await dialog.getByText(/^Sends 3 chapters, estimated/).waitFor();
		await dialog.getByLabel("to", { exact: true }).fill("40");
		await dialog.getByText("The book has 30 raw chapters.").waitFor();
		expect(await dialog.getByRole("button", { name: "Start translating" }).isDisabled()).toBe(true);

		await dialog.getByRole("button", { name: "Cancel" }).click();
		await dialog.waitFor({ state: "hidden" });
		expect(app.fake.calls.length).toBe(calls);
		expect(app.runs.activity("dialog")).toBeNull();
		expect(app.errors).toEqual([]);
	});

	test("a budget typed in the dialog is planned, shown and confirmed: Start starts the run under it", async () => {
		const id = await app.makeNovel("prepassed", "typed-budget");
		const page = await open(id);
		await page.getByRole("button", { name: "Translate…" }).click();
		const dialog = page.getByRole("dialog", { name: "Translate" });
		await dialog.getByText("No budget: this run can spend without a cap.").waitFor();
		await dialog.getByLabel("Budget in dollars").fill("40");
		await dialog
			.getByText("The run pauses when this novel's spend reaches the budget of $40.00.")
			.waitFor();
		await dialog.getByRole("button", { name: "Start translating" }).click();
		// Refused as a changed plan, the dialog would stay open with planChangedText.
		await dialog.waitFor({ state: "hidden" });
		await stepIs(page, "Translate", "Done");
		const workspace = openWorkspace(join(app.library, id));
		try {
			expect(workspace.config.budgetUsd).toBe(40);
		} finally {
			workspace.close();
		}
		expect(app.errors).toEqual([]);
	});

	test("Start waits for a plan of the current fields, and stays off when planning fails", async () => {
		const page = await open(await app.makeNovel("prepassed", "plan-gate"));
		// Plans are the only GET server calls that carry a run command.
		const isPlan = (url: string) =>
			url.includes("/_serverFn/") && decodeURIComponent(url).includes('"command"');
		const held: (() => Promise<void>)[] = [];
		// Every request the matcher caught, by method: plans are GET; a start is a POST with its data in the body.
		const methods: string[] = [];
		await page.route(
			(url) => isPlan(url.href),
			(route) => {
				methods.push(route.request().method());
				held.push(() => route.continue());
			},
		);
		try {
			await page.getByRole("button", { name: "Translate…" }).click();
			const dialog = page.getByRole("dialog", { name: "Translate" });
			const start = dialog.getByRole("button", { name: "Start translating" });
			await dialog.getByText("Working out what this run will send…").waitFor();
			while (held.length === 0) await page.waitForTimeout(50);
			expect(await start.isDisabled()).toBe(true);

			// The plan arrives: Start opens.
			await page.unroute((url) => isPlan(url.href));
			for (const release of held.splice(0)) await release();
			await dialog.getByText(/chapters, estimated/).waitFor();
			expect(await start.isDisabled()).toBe(false);

			// Planning fails for new fields: Start closes again and says why.
			await page.route(
				(url) => isPlan(url.href),
				(route) => route.abort(),
			);
			await dialog.getByLabel("at most").fill("2");
			await dialog.getByRole("alert").waitFor();
			expect(await start.isDisabled()).toBe(true);
			await dialog.getByRole("button", { name: "Cancel" }).click();
			await dialog.waitFor({ state: "hidden" });
		} finally {
			await page.unrouteAll();
		}
		expect(methods.length).toBeGreaterThan(0);
		expect(methods.every((method) => method === "GET")).toBe(true);
		expect(app.runs.activity("plan-gate")).toBeNull();
		// The aborted plans log a failed load; those are the only errors this test may leave,
		// and they are cleared so the tests after it start clean.
		const failedLoad = "Failed to load resource: net::ERR_FAILED";
		expect(app.errors.splice(0).filter((error) => error !== failedLoad)).toEqual([]);
	});

	test("Start refuses a plan that changed since the dialog showed it, and shows the new numbers (U28)", async () => {
		const id = await app.makeNovel("prepassed", "moved");
		const page = await open(id);
		await page.getByRole("button", { name: "Translate…" }).click();
		const dialog = page.getByRole("dialog", { name: "Translate" });
		await dialog.getByText(new RegExp(`^Sends ${TO_TRANSLATE} chapters, estimated`)).waitFor();
		const calls = app.fake.calls.length;

		// The page's revision polls are held, so it cannot notice the change before Start does:
		// only the server's check under the lock can refuse it.
		const isPoll = (url: URL) =>
			url.pathname.includes("/_serverFn/") && !decodeURIComponent(url.search).includes('"command"');
		const held: (() => Promise<void>)[] = [];
		await page.route(isPoll, (route) => {
			// The start is a POST; only the GET polls wait.
			if (route.request().method() !== "GET") return route.continue();
			held.push(() => route.continue());
		});
		try {
			await translateElsewhere(id, 11);
			await dialog.getByRole("button", { name: "Start translating" }).click();
			await dialog.getByText(planChangedText).waitFor();
			// Planned again: chapter 11 is no longer in the run.
			await dialog
				.getByText(new RegExp(`^Sends ${TO_TRANSLATE - 1} chapters, estimated`))
				.waitFor();
		} finally {
			await page.unroute(isPoll);
			for (const release of held.splice(0)) await release();
		}
		expect(app.runs.activity(id)).toBeNull();
		expect(app.fake.calls.length).toBe(calls);

		// Start on the new plan goes.
		await dialog.getByRole("button", { name: "Start translating" }).click();
		await dialog.waitFor({ state: "hidden" });
		await stepIs(page, "Translate", "Done");
		expect(app.errors).toEqual([]);
	});

	test("learn keeps back fewer chapters than there are pairs, so a small novel gets past Learn", async () => {
		const page = await open(await app.makeNovel("aligned", "few-pairs"));
		await page.getByRole("button", { name: "Learn…" }).first().click();
		const dialog = page.getByRole("dialog");
		const field = dialog.getByLabel("Chapters kept back to test quality");
		await field.waitFor();
		const start = dialog.getByRole("button", { name: "Start learning" });
		// Every pair kept back leaves nothing to learn from: refused before anything starts.
		const pairs = Number(
			/at least one of the (\d+) pairs/.exec((await dialog.textContent()) ?? "")?.[1] ?? 0,
		);
		expect(pairs).toBeGreaterThan(1);
		await field.fill(String(pairs));
		await dialog.getByText(/^Enter a whole number from 0 to /).waitFor();
		expect(await start.isDisabled()).toBe(true);
		await field.fill("1");
		// Start opens once the learn plan for this number has come (Fable 2).
		await dialog.getByText(/^About \$[\d.]+ in all\./).waitFor();
		expect(await start.isDisabled()).toBe(false);
		await start.click();
		await dialog.waitFor({ state: "hidden" });
		await stepIs(page, "Learn", "Done");
		expect(app.errors).toEqual([]);
	});

	test("learn, then prepass, then translate start from the page and each completes", async () => {
		const page = await open(await app.makeNovel("aligned", "flow"));
		await runFromPage(page, "Learn…", "Start learning", "Learn");
		await runFromPage(page, "Run the prepass…", "Start the prepass", "Prepass");

		await page.getByRole("button", { name: "Translate…" }).click();
		const dialog = page.getByRole("dialog", { name: "Translate" });
		await dialog.getByText(/chapters, estimated/).waitFor();
		await dialog.getByRole("button", { name: "Start translating" }).click();
		await dialog.waitFor({ state: "hidden" });
		// While it runs, the other starts wait and say why.
		const again = row(page, "Learn").getByRole("button", { name: "Learn again…" });
		await row(page, "Learn")
			.getByText("Wait until the translate run ends, or stop it above.")
			.waitFor();
		expect(await again.isDisabled()).toBe(true);

		await stepIs(page, "Translate", "Done");
		await row(page, "Translate")
			.getByText(new RegExp(`^${TO_TRANSLATE} done`))
			.waitFor();
		await page.getByText(/^Last run: Translate run \d+, finished at/).waitFor();
		expect(app.errors).toEqual([]);
	});

	test("a refusal naming minors shows the clearance card; its steps enable in order and translation continues without the chapter", async () => {
		const id = await app.makeNovel("prepassed", "minors");
		const flagged = "## Chapter to translate\n\n第15章";
		const scripted = createFakeEngine({
			delayMs: 120,
			respond: (request) =>
				request.purpose === "translate" && request.body.includes(flagged)
					? { kind: "refusal", category: "sexual content involving minors" }
					: reply("zh", request),
		});
		const engines: EngineProvider = () => ({ kind: "ready", engine: scripted });
		const before = runtime().engines;
		configureRuntime({ engines: () => engines });
		try {
			const page = await open(id);
			await page.getByRole("button", { name: "Translate…" }).click();
			await page
				.getByRole("dialog")
				.getByText(/chapters, estimated/)
				.waitFor();
			await page.getByRole("button", { name: "Start translating" }).click();

			const card = page.getByRole("region", { name: "Clearance" });
			await card.waitFor({ timeout: 30_000 });
			const refusedAt = scripted.calls.length;
			await card.getByRole("heading", { name: "Translation is paused" }).waitFor();
			await card
				.getByText(
					"Raw chapter 15 was flagged for sexual content involving minors. It will not be sent or translated.",
				)
				.waitFor();
			await card.getByText(/everything learned before now is set aside/).waitFor();
			expect(await card.getByRole("button").count()).toBe(1);

			// The card comes from the store, so a reload keeps it.
			await page.reload();
			await page.locator('section[data-hydrated="true"]').waitFor();
			await card.waitFor();
			const step = (name: string) => card.getByRole("button", { name });
			expect(await step("Refresh the chapter notes").count()).toBe(0);
			expect(await step("Continue translating").count()).toBe(0);

			await step("Rebuild what was learned").click();
			await page
				.getByRole("dialog", { name: "Learn" })
				.getByRole("button", { name: "Start learning" })
				.click();
			await step("Refresh the chapter notes").waitFor({ timeout: 30_000 });
			expect(await step("Continue translating").count()).toBe(0);

			await step("Refresh the chapter notes").click();
			await page
				.getByRole("dialog", { name: "Prepass" })
				.getByRole("button", { name: "Start the prepass" })
				.click();
			await step("Continue translating").waitFor({ timeout: 30_000 });

			await step("Continue translating").click();
			const dialog = page.getByRole("dialog", { name: "Translate" });
			await dialog.getByText(/chapters, estimated/).waitFor();
			await dialog.getByRole("button", { name: "Start translating" }).click();

			await card.waitFor({ state: "detached", timeout: 30_000 });
			await stepIs(page, "Translate", "Done");
			await row(page, "Translate")
				.getByText(/ 1 blocked /)
				.waitFor();
			const after = scripted.calls.slice(refusedAt);
			expect(after.length).toBeGreaterThan(0);
			expect(after.some((call) => call.body.includes("第15章"))).toBe(false);
			expect(app.errors).toEqual([]);
		} finally {
			configureRuntime({ engines: before });
		}
	});

	test("after a refusal naming minors, earlier chapters are set aside, then come back without a second paid call (U20, U21)", async () => {
		const id = await app.makeNovel("prepassed", "release");
		// Chapters 11 to 14 are translated, and the run's export builds the EPUB.
		await translateElsewhere(id, 11, 14);
		const flagged = "## Chapter to translate\n\n第15章";
		const scripted = createFakeEngine({
			delayMs: 120,
			respond: (request) =>
				request.purpose === "translate" && request.body.includes(flagged)
					? { kind: "refusal", category: "sexual content involving minors" }
					: reply("zh", request),
		});
		const engines: EngineProvider = () => ({ kind: "ready", engine: scripted });
		const before = runtime().engines;
		configureRuntime({ engines: () => engines });
		const download = (page: Page) => page.getByRole("link", { name: "Download" });
		const machine = (page: Page) => page.getByRole("region", { name: "Machine translation" });
		try {
			const page = await open(id);
			await page.goto(`${app.url}/n/${id}/export`);
			await download(page).waitFor();

			await open(id);
			await page.getByRole("button", { name: "Translate…" }).click();
			const dialog = page.getByRole("dialog", { name: "Translate" });
			await dialog.getByText(/chapters, estimated/).waitFor();
			await dialog.getByRole("button", { name: "Start translating" }).click();
			const card = page.getByRole("region", { name: "Clearance" });
			await card.waitFor({ timeout: 30_000 });
			await card
				.getByText(/^4 translated chapters are set aside until Translate runs again\./)
				.waitFor();

			// Chapter 11 was translated before the flag: its text is set aside, and so is the EPUB.
			await page.goto(`${app.url}/n/${id}/chapters/11`);
			await page.getByText("Set aside until Translate runs again.").waitFor();
			expect(await machine(page).count()).toBe(0);
			await page.goto(`${app.url}/n/${id}/export`);
			await page.getByRole("heading", { name: "Export" }).waitFor();
			expect(await download(page).count()).toBe(0);

			// The three steps.
			await open(id);
			const step = (name: string) => card.getByRole("button", { name });
			for (const [name, dialogName, start] of [
				["Rebuild what was learned", "Learn", "Start learning"],
				["Refresh the chapter notes", "Prepass", "Start the prepass"],
				["Continue translating", "Translate", "Start translating"],
			] as const) {
				await step(name).click({ timeout: 30_000 });
				const next = page.getByRole("dialog", { name: dialogName });
				if (dialogName === "Translate") {
					await next.getByText(/^4 chapters translated before are kept as they are/).waitFor();
				}
				const calls = scripted.calls.length;
				await next.getByRole("button", { name: start }).click();
				await next.waitFor({ state: "hidden" });
				if (dialogName === "Translate") {
					await card.waitFor({ state: "detached", timeout: 30_000 });
					// Nothing of chapters 11 to 14 was sent again.
					const resent = scripted.calls
						.slice(calls)
						.filter((call) => /## Chapter to translate\n\n第1[1-4]章/.test(call.body));
					expect(resent).toEqual([]);
				}
			}

			await page.goto(`${app.url}/n/${id}/chapters/11`);
			await machine(page).waitFor();
			await page.goto(`${app.url}/n/${id}/export`);
			await download(page).waitFor();
			expect(app.errors).toEqual([]);
		} finally {
			configureRuntime({ engines: before });
		}
	});
});

test("Fable 5: with nothing pending, flagged and refused chapters are named, with a link to the flagged ones", async () => {
	const id = await app.makeNovel("translated", "attention");
	// A run that left raw 11 and 12 flagged and 13 refused, then a fresh EPUB, as a terminal would.
	const workspace = openWorkspace(join(app.library, id), { exclusive: "test" });
	try {
		const { store } = workspace;
		const runId = store.startRun("translate");
		const choice = { engine: "claude-api", model: "claude-sonnet-5-5" } as const;
		const base = {
			purpose: "translate",
			runId,
			...choice,
			requested: { ...choice, effort: "medium", thinking: "adaptive" },
			attempts: 1,
			usage: ZERO_USAGE,
			costUsd: 0.01,
			costIsEstimate: false,
			createdAt: new Date().toISOString(),
			generation: store.clearance(),
		} as const;
		const rows: Translation[] = [
			...[11, 12].map(
				(rawIndex): Translation => ({
					...base,
					rawIndex,
					status: "flagged",
					text: `# Chapter ${rawIndex}\n\nMachine text.`,
					findings: [{ severity: "flag", check: "leftover-cjk", samples: ["青云"] }],
					prefixHash: "p",
					promptHash: null,
				}),
			),
			{
				...base,
				rawIndex: 13,
				status: "refused",
				refusedBy: ["claude-api"],
				unasked: [],
				detail: "Declined.",
			},
		];
		for (const translation of rows) store.saveTranslation(translation, []);
		store.endRun(runId, "finished");
		await exportNovel(workspace, { withHuman: null, epubPath: null });
	} finally {
		workspace.close();
	}

	const page = await open(id);
	await page.getByText(/^Every step is done, but 3 chapters need attention\./).waitFor();
	const translate = row(page, "Translate");
	await translate.getByText("Done, 3 chapters need attention.").waitFor();
	await translate.getByRole("link", { name: "Show the flagged chapters" }).click();
	await page.waitForURL(/\/chapters\?filter=flagged$/);
	await page.getByRole("button", { name: "Redo flagged chapters…" }).waitFor();
	expect(app.errors).toEqual([]);
});

test("Fable 2 and 3: the learn dialog names each model with its calls and estimate, and what a changed holdout sets aside", async () => {
	const page = await open(await app.makeNovel("translated", "learn-plan"));
	const calls = app.fake.calls.length;
	await row(page, "Learn").getByRole("button", { name: "Learn again…" }).click();
	const dialog = page.getByRole("dialog", { name: "Learn" });
	await dialog
		.getByText(/ checks and reads each pair: at most \d+ calls?, about \$[\d.]+\.$/)
		.waitFor();
	await dialog
		.getByText(/ writes the style guide and the voices: at most \d+ calls?, about \$[\d.]+\.$/)
		.waitFor();
	await dialog.getByText(/^About \$[\d.]+ in all\./).waitFor();
	// The recorded holdout sets nothing aside.
	expect(await dialog.getByText(/set aside/).count()).toBe(0);

	const field = dialog.getByLabel("Chapters kept back to test quality");
	await field.fill(String(Number(await field.inputValue()) - 1));
	await dialog
		.getByText(
			new RegExp(
				`^Keeping back a different number of chapters changes what is learned, so all ${TO_TRANSLATE} translated chapters are set aside\\. Translating them again costs about \\$[\\d.]+\\.$`,
			),
		)
		.waitFor();
	expect(await dialog.getByRole("button", { name: "Start learning" }).isEnabled()).toBe(true);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	expect(app.fake.calls.length).toBe(calls);
	expect(app.errors).toEqual([]);
});

test("U78: a model whose engine has no key: the translate dialog says why Start is off and what to set up", async () => {
	const keyless = await startApp({ delayMs: 120, unavailable: ["openai-api"] });
	try {
		const id = await keyless.makeNovel("prepassed", "keyless");
		const page = keyless.page;
		await page.goto(`${keyless.url}/n/${id}`);
		await page.locator('section[data-hydrated="true"]').waitFor();
		await page.getByRole("button", { name: "Translate…" }).click();
		const dialog = page.getByRole("dialog", { name: "Translate" });
		await dialog.getByText(/^Sends \d+ chapters, estimated/).waitFor();
		await dialog.getByLabel("Model").selectOption("gpt-6.2-sol");
		await dialog
			.getByText(/^No engine can be used: openai-api is unavailable \(no key\)\./)
			.waitFor();
		expect(await dialog.getByText(/estimated \$0\.00/).count()).toBe(0);
		expect(await dialog.getByRole("button", { name: "Start translating" }).isDisabled()).toBe(true);
		expect(keyless.errors).toEqual([]);
	} finally {
		await keyless.close();
	}
});
