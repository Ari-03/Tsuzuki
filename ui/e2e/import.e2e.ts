// The import and alignment pages in a real browser (DESIGN sections 8 and 9;
// P11): uploading folders and an EPUB, skipped files, a fix by hand, and the
// paid check of weak pairs on the fake engine.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { alignNovel } from "../../src/app/index.ts";
import { openWorkspace } from "../../src/store/index.ts";
import { makeFixtures, RAW } from "../../tests/e2e/helpers.ts";
import { pipelineView } from "../src/server/views.ts";
import { type App, startApp } from "./harness.ts";

const FIXTURES = join(import.meta.dir, "..", "..", "tests", "fixtures");

let app: App;
let fixtures: Awaited<ReturnType<typeof makeFixtures>>;
beforeAll(async () => {
	app = await startApp();
	fixtures = await makeFixtures("zh");
	copyFileSync(
		join(FIXTURES, "ingest", "zh", "notes.pdf"),
		join(fixtures.root, "raw", "notes.pdf"),
	);
});
afterAll(async () => {
	await app?.close();
	fixtures?.cleanup();
});

const hashes = (dir: string) =>
	readdirSync(dir).map((name) => [name, Bun.hash(readFileSync(join(dir, name))).toString()]);

describe("import", () => {
	test("both fixture folders import, the .pdf is skipped, and Align is next", async () => {
		const id = await app.makeNovel("created", "imp", "Import Novel");
		const { page } = app;
		const rawDir = join(fixtures.root, "raw");
		const humanDir = join(fixtures.root, "human");
		const before = [hashes(rawDir), hashes(humanDir)];

		await page.goto(`${app.url}/n/${id}/import`);
		await page.getByRole("heading", { name: "Import", exact: true }).waitFor();
		const importButton = page.getByRole("button", { name: "Import", exact: true });
		expect(await importButton.isDisabled()).toBe(true);

		const rawFiles = readdirSync(rawDir).map((name) => join(rawDir, name));
		await page.getByLabel("Raw novel: choose files").setInputFiles(rawFiles);
		await page.getByText(`${rawFiles.length} files,`).waitFor();
		await page.getByLabel("Fan translation: choose a folder").setInputFiles(humanDir);
		await page.getByText("10 files,").waitFor();
		await importButton.click();

		const result = page.getByRole("region", { name: "Imported" });
		await result.getByText(/^Imported 13 raw chapters, from “.+” to “.+”\.$/).waitFor();
		// No fan chapter is cleared before its pair is checked (H7), so each is named by its number.
		await result
			.getByText("Imported 10 fan-translated chapters, from chapter 1 to chapter 10.")
			.waitFor();
		await result.getByText("notes.pdf").waitFor();
		await result.getByText(/only \.epub, \.txt, \.md, \.html and \.htm files are read/).waitFor();
		await page.getByText(`Now imported: ${RAW} raw chapters.`).waitFor();
		await result.getByRole("link", { name: "Go to the pairing" }).waitFor();

		const workspace = openWorkspace(join(app.library, id));
		try {
			expect(
				pipelineView(workspace, (engine) => ({ kind: "unavailable", id: engine, reason: "test" }))
					.next,
			).toBe("align");
		} finally {
			workspace.close();
		}
		// The owner's files are only read.
		expect([hashes(rawDir), hashes(humanDir)]).toEqual(before);
		expect(app.errors).toEqual([]);
	});

	test("U39: a title blocked after the import leaves the open receipt at the next revision poll", async () => {
		const id = await app.makeNovel("created", "imp-withdrawn", "Withdrawn Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/import`);
		const rawDir = join(fixtures.root, "raw");
		const rawFiles = readdirSync(rawDir)
			.filter((name) => name.endsWith(".txt"))
			.map((name) => join(rawDir, name));
		await page.getByLabel("Raw novel: choose files").setInputFiles(rawFiles);
		const importButton = page.getByRole("button", { name: "Import", exact: true });
		while (!(await importButton.isEnabled())) await Bun.sleep(20);
		await importButton.click();
		const result = page.getByRole("region", { name: "Imported" });
		await result.getByText(`Imported ${RAW} raw chapters, from “第1章” to “第${RAW}章”.`).waitFor();

		// A terminal command's content check blocks the last chapter while the receipt is open.
		const workspace = openWorkspace(join(app.library, id), { exclusive: "prepass" });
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
		await result
			.getByText(`Imported ${RAW} raw chapters, from “第1章” to chapter ${RAW}.`)
			.waitFor({ timeout: 10_000 });
		expect(await page.content()).not.toContain(`第${RAW}章`);
		expect(app.errors).toEqual([]);
	});

	test("an EPUB imports, with the minimum length the page offers for it", async () => {
		const id = await app.makeNovel("created", "imp-epub", "EPUB Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/import`);
		await page.getByLabel("Raw novel: choose files").setInputFiles(join(FIXTURES, "epub2-ko.epub"));
		await page.getByText(/epub2-ko\.epub, /).waitFor();
		await page.getByLabel("Skip EPUB parts shorter than").fill("1");
		await page.getByRole("button", { name: "Import", exact: true }).click();
		const result = page.getByRole("region", { name: "Imported" });
		await result.getByText("Imported 2 raw chapters, from “1화” to “2화”.").waitFor();
		await result.getByText("Next, import the fan translation.").waitFor();
		expect(app.errors).toEqual([]);
	});
});

describe("alignment", () => {
	test("a fix by hand shows as set by hand and survives the paid check, which marks pairs checked", async () => {
		const id = await app.makeNovel("aligned", "al", "Align Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/align`);
		await page.getByText("10 pairs. Translation starts at raw chapter 11.").waitFor();

		await page.getByRole("link", { name: /^All/ }).click();
		await page.waitForURL(/show=all/);
		const row = (raw: string) =>
			page.locator("tbody tr").filter({ has: page.getByRole("cell", { name: raw, exact: true }) });
		await page.getByRole("button", { name: "Fix raw 3" }).click();
		const form = page.getByRole("form", { name: "Fix this pair" });
		await form.getByLabel("Fan translation to").fill("3");
		await form.getByRole("button", { name: "Save the fix" }).click();
		await page
			.getByText(
				/^Saved\. Raw chapter 3 is now paired with fan-translated chapter 3, set by hand\./,
			)
			.waitFor();
		await row("3").getByText("set by hand").waitFor();

		const calls = app.fake.calls.length;
		await page.getByRole("button", { name: "Check weak pairs…" }).click();
		const dialog = page.getByRole("dialog", { name: "Check weak pairs?" });
		await dialog.getByText(/This costs a little money/).waitFor();
		await dialog.getByText(/^No budget: this check can spend without a cap\./).waitFor();
		await dialog.getByRole("button", { name: "Check the pairs" }).click();
		// Fable 4: the check is a run, so the panel shows its spend live, with Pause and Stop.
		const panel = page.getByRole("region", { name: "Run in progress" });
		await panel.getByRole("button", { name: "Pause" }).waitFor();
		await panel.getByRole("button", { name: "Stop" }).waitFor();
		await panel.getByText("Spent", { exact: true }).waitFor();
		await page.getByText(/now marked as checked\.$/).waitFor({ timeout: 15_000 });
		expect(app.fake.calls.length).toBeGreaterThan(calls);

		await row("10").getByText("checked", { exact: true }).waitFor();
		await row("3").getByText("set by hand").waitFor();
		expect(app.errors).toEqual([]);
	});

	test("Cancel on the paid check spends nothing", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/al/align`);
		const calls = app.fake.calls.length;
		await page.getByRole("button", { name: "Check weak pairs…" }).click();
		const dialog = page.getByRole("dialog", { name: "Check weak pairs?" });
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await dialog.waitFor({ state: "hidden" });
		expect(app.fake.calls.length).toBe(calls);
	});

	test("a terminal align that starts and ends between two looks shows, and a hidden tab catches up when shown (U32)", async () => {
		const id = await app.makeNovel("aligned", "polled", "Polled Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/align?show=all`);
		await page.getByText("10 pairs. Translation starts at raw chapter 11.").waitFor();
		const row = (raw: string) =>
			page.locator("tbody tr").filter({ has: page.getByRole("cell", { name: raw, exact: true }) });

		// `tsuzuki align --set`: takes the lock, saves a pair by hand and lets go, in a few milliseconds.
		const alignElsewhere = async (raw: number) => {
			const workspace = openWorkspace(join(app.library, id), { exclusive: "align" });
			try {
				await alignNovel(workspace, {
					overrides: [{ raw: { from: raw, to: raw }, human: { from: raw, to: raw } }],
					reset: false,
				});
			} finally {
				workspace.close();
			}
		};
		const navigations = { count: 0 };
		const count = () => navigations.count++;
		page.on("framenavigated", count);
		try {
			await alignElsewhere(3);
			// Within two polls, without a reload.
			await row("3").getByText("set by hand").waitFor({ timeout: 6_500 });

			// A hidden tab does not ask; once shown it asks at once.
			const show = (state: "hidden" | "visible") =>
				page.evaluate((visibility) => {
					Object.defineProperty(document, "visibilityState", {
						configurable: true,
						get: () => visibility,
					});
					document.dispatchEvent(new Event("visibilitychange"));
				}, state);
			await show("hidden");
			await alignElsewhere(4);
			await page.waitForTimeout(3_500);
			expect(await row("4").getByText("set by hand").count()).toBe(0);
			await show("visible");
			await row("4").getByText("set by hand").waitFor({ timeout: 1_500 });
			expect(navigations.count).toBe(0);
		} finally {
			page.off("framenavigated", count);
		}
		expect(app.errors).toEqual([]);
	});
});
