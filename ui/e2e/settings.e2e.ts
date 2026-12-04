// The export and settings pages in a real browser (DESIGN section 9; P14):
// building and downloading the EPUB, the remembered "fan-translated chapters
// first" choice, saving a budget, a provider that is not set up, and no key in
// anything the browser receives.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineProvider } from "../../src/engines/engine.ts";
import { configureRuntime, runtime } from "../src/server/runtime.ts";
import { type App, startApp } from "./harness.ts";

// Key-shaped values in the server's environment. Nothing reads them (the engines are
// fake), so any of them in a response means something leaked.
const KEYS = {
	ANTHROPIC_API_KEY: `sk-ant-e2e-${crypto.randomUUID()}`,
	OPENAI_API_KEY: `sk-proj-e2e-${crypto.randomUUID()}`,
};
const saved = Object.fromEntries(Object.keys(KEYS).map((name) => [name, process.env[name]]));

// Everything the browser received in this file: page sources, server-function replies, downloads.
const bodies: string[] = [];
const reading: Promise<void>[] = [];

let app: App;
beforeAll(async () => {
	Object.assign(process.env, KEYS);
	app = await startApp({ delayMs: 0 });
	app.page.on("response", (response) => {
		// An event stream never ends; its events carry only run state.
		if (response.headers()["content-type"]?.includes("text/event-stream")) return;
		reading.push(
			response.body().then(
				(body) => void bodies.push(body.toString("latin1")),
				() => {}, // a redirect or a download has no body here; downloads are read below
			),
		);
	});
});
afterAll(async () => {
	await app?.close();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const config = (id: string): unknown =>
	JSON.parse(readFileSync(join(app.library, id, "tsuzuki.json"), "utf8"));

describe("export and settings", () => {
	test("building the EPUB shows its facts, and Download returns a ZIP", async () => {
		const id = await app.makeNovel("translated", "book", "Moon Over the Pass");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/export`);
		// The translate run already built one; Build makes it again from the database.
		await page.getByRole("button", { name: "Build the EPUB" }).click();
		await page.getByText(/^Built\. The EPUB has \d+ chapters\.$/).waitFor();
		const plate = page.getByRole("region", { name: "The EPUB" });
		await plate.getByRole("heading", { name: "Moon Over the Pass" }).waitFor();
		await plate.getByText(/\d+(\.\d)? (KB|MB), built/).waitFor();
		await plate.getByText(join(app.library, id)).first().waitFor();

		const [download] = await Promise.all([
			page.waitForEvent("download"),
			plate.getByRole("link", { name: "Download" }).click(),
		]);
		const file = await download.path();
		const bytes = readFileSync(file);
		expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
		bodies.push(bytes.toString("latin1"));
		expect(app.errors).toEqual([]);
	});

	test("fan-translated chapters first changes the chapter count and is remembered", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/book/export`);
		const built = page.getByText(/^Built\. The EPUB has (\d+) chapters\.$/);
		const chapters = async () => Number(/(\d+)/.exec((await built.textContent()) ?? "")?.[1]);

		const choice = page.getByLabel("Put the fan-translated chapters first");
		expect(await choice.isChecked()).toBe(false);
		await page.getByRole("button", { name: "Build the EPUB" }).click();
		await built.waitFor();
		const without = await chapters();

		await choice.check();
		await page.getByRole("button", { name: "Build the EPUB" }).click();
		await page
			.getByText(new RegExp(`^Built\\. The EPUB has (?!${without} )\\d+ chapters\\.$`))
			.waitFor();
		const withHuman = await chapters();
		expect(withHuman).toBe(without + 10);
		await page.getByText("Fan-translated chapters, first").waitFor();

		await page.reload();
		await page.getByRole("region", { name: "The EPUB" }).waitFor();
		expect(await page.getByLabel("Put the fan-translated chapters first").isChecked()).toBe(true);
		expect(config("book")).toMatchObject({ export: { withHuman: true } });
		expect(app.errors).toEqual([]);
	});

	test("a saved budget shows on the pipeline page", async () => {
		const id = await app.makeNovel("imported", "budgeted", "Budgeted Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/settings`);
		// Save is enabled once the page is live; change nothing before that.
		await page.locator("button:enabled", { hasText: "Save settings" }).waitFor();
		const noCap = page.getByLabel("No cap");
		expect(await noCap.isChecked()).toBe(true);
		await noCap.uncheck();
		await page.getByRole("textbox", { name: "Budget" }).fill("60");
		await page.getByRole("button", { name: "Save settings" }).click();
		await page.getByText("Saved.", { exact: true }).waitFor();
		expect(config(id)).toMatchObject({ budgetUsd: 60 });

		await page.goto(`${app.url}/n/${id}`);
		await page
			.getByRole("main")
			.getByText(/\$60\.00/)
			.first()
			.waitFor();
		expect(app.errors).toEqual([]);
	});

	test("a provider that is not set up shows the reason and what to do", async () => {
		const before = runtime().engines;
		const ready = before();
		const engines: EngineProvider = (engine) =>
			engine === "openai-api"
				? { kind: "unavailable", id: engine, reason: "OPENAI_API_KEY is not set" }
				: ready(engine);
		configureRuntime({ engines: () => engines });
		try {
			const { page } = app;
			await page.goto(`${app.url}/n/budgeted/settings`);
			const openai = page.getByRole("listitem", { name: "OpenAI" });
			await openai.getByText("Unavailable", { exact: true }).waitFor();
			await openai
				.getByText(/^OPENAI_API_KEY is not set\. Set OPENAI_API_KEY\. Do this in the terminal/)
				.waitFor();
			await openai.getByText(/declines are not tried again\.$/).waitFor();
			const claude = page.getByRole("listitem", { name: "Claude" });
			await claude.getByText("Ready", { exact: true }).waitFor();
		} finally {
			configureRuntime({ engines: before });
		}
		expect(app.errors).toEqual([]);
	});

	test("no key reaches the browser", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/budgeted/settings`);
		await page.getByRole("button", { name: "Save settings" }).waitFor();
		bodies.push(await page.content());
		bodies.push(await page.evaluate(() => JSON.stringify({ ...localStorage })));
		bodies.push(JSON.stringify(await page.context().cookies()));
		await Promise.all(reading);

		expect(bodies.length).toBeGreaterThan(10);
		for (const body of bodies) {
			// A key's shape at a word start; "task-" and the like are not keys.
			expect(body).not.toMatch(/\bsk-[\w-]{6,}/);
			for (const value of Object.values(KEYS)) expect(body).not.toContain(value);
		}
		expect(app.errors).toEqual([]);
	});
});
