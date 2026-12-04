// The frame in a real browser: the library, "New novel", and the live run
// panel steering a run the manager started (DESIGN section 9; P9).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RunRequest } from "../../src/app/index.ts";
import { type App, HARNESS_RAW, startApp } from "./harness.ts";

const TO_TRANSLATE = HARNESS_RAW - 10;

let app: App;
beforeAll(async () => {
	app = await startApp({ delayMs: 250 });
});
afterAll(async () => {
	await app?.close();
});

const translate = (concurrency: number): RunRequest => ({
	command: "translate",
	range: null,
	limit: null,
	retryFlagged: false,
	retryRefused: false,
	run: { concurrency },
});

describe("shell", () => {
	test("the library lists a fixture novel", async () => {
		await app.makeNovel("imported", "lotm", "Lord of the Mysteries");
		const { page } = app;
		await page.goto(`${app.url}/`);
		await page.getByRole("heading", { name: "Your novels" }).waitFor();
		const card = page.getByRole("link", { name: /Lord of the Mysteries/ });
		await card.waitFor();
		expect(await card.textContent()).toContain(`${HARNESS_RAW} raw, 10 fan-translated`);
	});

	test("creating a novel lands on its import page and writes its tsuzuki.json", async () => {
		const { page } = app;
		await page.goto(`${app.url}/`);
		await page.getByLabel("Title").fill("Moon Garden");
		expect(await page.getByLabel("Folder name").inputValue()).toBe("moon-garden");
		await page.getByLabel("Korean").check();
		await page.getByRole("button", { name: "Create the novel" }).click();
		await page.waitForURL(`${app.url}/n/moon-garden/import`);
		await page.getByRole("heading", { name: "Moon Garden" }).waitFor();
		await page.getByText("Korean").first().waitFor();
		expect(existsSync(join(app.library, "moon-garden", "tsuzuki.json"))).toBe(true);
	});

	test("a bad folder name shows an error and creates nothing", async () => {
		const { page } = app;
		const before = readdirSync(app.library).sort();
		await page.goto(`${app.url}/`);
		await page.getByLabel("Title").fill("Escape");
		await page.getByLabel("Folder name").fill("../escape");
		await page.getByRole("button", { name: "Create the novel" }).click();
		await page.getByText(/Use letters, digits, spaces, dots, dashes and underscores/).waitFor();
		expect(readdirSync(app.library).sort()).toEqual(before);
		expect(existsSync(join(app.library, "..", "escape"))).toBe(false);
	});

	test("the panel follows a run live, and Pause, Resume and Stop steer it", async () => {
		const id = await app.makeNovel("prepassed", "running", "Running Novel");
		const { page, runs } = app;
		await page.goto(`${app.url}/n/${id}`);
		await page.getByRole("heading", { name: "Running Novel" }).waitFor();

		await runs.start(id, translate(2));
		const panel = page.getByRole("region", { name: "Run in progress" });
		await panel.waitFor();
		await panel.getByText("Spent").waitFor();
		await panel.getByText(/claude-api/).waitFor();

		// The numbers move without a reload.
		const progress = panel.getByText(new RegExp(`of ${TO_TRANSLATE} chapters`));
		const first = await progress.textContent();
		const deadline = Date.now() + 15_000;
		while ((await progress.textContent()) === first) {
			if (Date.now() > deadline) throw new Error(`progress stayed at "${first}"`);
			await Bun.sleep(100);
		}
		await panel
			.getByRole("list", { name: "Latest" })
			.getByText(/done, \$/)
			.first()
			.waitFor();

		await panel.getByRole("button", { name: "Pause" }).click();
		await panel.getByText("Paused", { exact: true }).waitFor({ timeout: 15_000 });
		await panel.getByText(/^Paused\. Everything that was in progress is saved/).waitFor();
		const pausedAt = await progress.textContent();
		await Bun.sleep(800);
		expect(await progress.textContent()).toBe(pausedAt);

		await panel.getByRole("button", { name: "Resume" }).click();
		await panel.getByText(/^Running, 2 chapters in progress$/).waitFor({ timeout: 15_000 });

		await panel.getByRole("button", { name: "Stop" }).click();
		const dialog = page.getByRole("dialog", { name: "Stop this run?" });
		await dialog.waitFor();
		await dialog.getByText(/in progress\. Stopping cuts/).waitFor();
		await dialog.getByRole("button", { name: "Stop now" }).click();

		const end = page.getByRole("region", { name: "Last run" });
		await end.getByText(/^Stopped\./).waitFor({ timeout: 15_000 });
		expect(runs.activity(id)).toBeNull();
		await end.getByRole("button", { name: "Dismiss" }).click();
		await end.waitFor({ state: "detached" });
		expect(app.errors).toEqual([]);
	});
});
