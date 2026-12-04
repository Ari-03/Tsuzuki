// The frame in a real browser: the library, "New novel", and the live run
// panel steering a run the manager started (DESIGN section 9; P9).

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunRequest } from "../../src/app/index.ts";
import { NEEDS_UPGRADE } from "../../src/store/index.ts";
import { type App, HARNESS_RAW, startApp, until } from "./harness.ts";

const TO_TRANSLATE = HARNESS_RAW - 10;

let app: App;
beforeAll(async () => {
	app = await startApp({ delayMs: 250 });
});
afterAll(async () => {
	await app?.close();
});

const translate = (concurrency: number, limit: number | null = null): RunRequest => ({
	command: "translate",
	range: null,
	limit,
	retryFlagged: false,
	retryRefused: false,
	run: { concurrency },
});

describe("shell", () => {
	test("Fable F8: an unknown novel answers 404 with a plain page", async () => {
		const response = await fetch(`${app.url}/n/nope`);
		expect(response.status).toBe(404);
		expect(await response.text()).toContain("There is no novel");
		const { page } = app;
		const answer = await page.goto(`${app.url}/n/nope/glossary`);
		expect(answer?.status()).toBe(404);
		await page.getByText(/^There is no novel .nope. in the library folder\.$/).waitFor();
		await page.getByRole("link", { name: "Go to your novels" }).waitFor();
		// The browser logs the 404 itself; nothing else may fail.
		expect(app.errors.filter((error) => !error.includes("404"))).toEqual([]);
		app.errors.length = 0;
	});

	test("a novel an older Tsuzuki last used shows how to upgrade it on every page, not a 500", async () => {
		const dir = join(app.library, await app.makeNovel("imported", "old-novel", "Old Novel"));
		const db = new Database(join(dir, "tsuzuki.db"));
		db.run("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
		db.close();
		try {
			const { page } = app;
			for (const path of ["", "/glossary", "/chapters", "/export"]) {
				const answer = await page.goto(`${app.url}/n/old-novel${path}`);
				expect(answer?.status()).toBe(404);
				await page.getByText(NEEDS_UPGRADE, { exact: true }).waitFor();
			}
			await page.goto(app.url);
			await page.getByText(NEEDS_UPGRADE, { exact: true }).waitFor();
			// Reading never upgrades: the database is as the older Tsuzuki left it.
			const after = new Database(join(dir, "tsuzuki.db"), { readonly: true });
			const version = after
				.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'")
				.get();
			after.close();
			expect(version?.value).toBe("5");
			expect(app.errors.filter((error) => !error.includes("404"))).toEqual([]);
			app.errors.length = 0;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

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

	test("a Stop confirmation opened on one run never stops the next one (U33)", async () => {
		const id = await app.makeNovel("prepassed", "two-runs", "Two Runs");
		const { page, runs } = app;
		const eventsPath = `/api/novels/${id}/events`;
		const hello = (activity: ReturnType<typeof runs.activity>) =>
			`retry: 100\nevent: hello\ndata: ${JSON.stringify({ type: "hello", serverId: "test", activity, last: null })}\n\n`;

		// Run 1: two chapters, one at a time, so one is in flight when Stop is pressed.
		await runs.start(id, translate(1, 2));
		const first = runs.activity(id);
		// The page's event stream is served from here: run 1 as it is now, then, on the
		// reconnect, run 2 directly, as a page that missed run 1's end would hear it.
		let second: (body: string) => void = () => {};
		const secondBody = new Promise<string>((resolve) => {
			second = resolve;
		});
		let connections = 0;
		await page.route(
			(url) => url.pathname === eventsPath,
			async (route) => {
				connections += 1;
				if (connections === 1)
					return route.fulfill({ contentType: "text/event-stream", body: hello(first) });
				if (connections === 2) {
					return route.fulfill({ contentType: "text/event-stream", body: await secondBody });
				}
				return route.continue();
			},
		);
		try {
			await page.goto(`${app.url}/n/${id}`);
			const panel = page.getByRole("region", { name: "Run in progress" });
			await panel.getByText(/^Running, 1 chapter in progress$/).waitFor();
			await panel.getByRole("button", { name: "Stop" }).click();
			const dialog = page.getByRole("dialog", { name: "Stop this run?" });
			await dialog.waitFor();

			// Run 1 ends and run 2 starts while the page hears nothing.
			await until(() => runs.activity(id) === null, 15_000);
			await runs.start(id, translate(1, 12));
			const next = runs.activity(id);
			expect(next?.kind === "run" && first?.kind === "run" && next.runId !== first.runId).toBe(
				true,
			);
			second(hello(next));
			await panel.getByText(/^\d+ of 12 chapters$/).waitFor();
			await page.waitForTimeout(300);

			// Whatever the dialog shows now, pressing it must not stop run 2.
			if (await dialog.isVisible()) {
				await dialog.getByRole("button", { name: "Stop now" }).click();
			}
			const end = page.getByRole("region", { name: "Last run" });
			await end.getByText(/^Translate finished\./).waitFor({ timeout: 30_000 });
		} finally {
			await page.unrouteAll();
		}
		expect(app.errors).toEqual([]);
	});
});
