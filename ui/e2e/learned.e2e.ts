// The glossary and eval pages in a real browser (DESIGN section 9; P13): the
// fixture's locked terms, search that survives a reload, the style guide tab,
// and an eval started from the page whose report renders and links into the reader.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HOLDOUT } from "../../tests/e2e/helpers.ts";
import { type App, startApp } from "./harness.ts";

let app: App;
beforeAll(async () => {
	app = await startApp({ delayMs: 60 });
});
afterAll(async () => {
	await app?.close();
});

describe("glossary", () => {
	test("lists the two locked terms, filters by search, and keeps the search after a reload", async () => {
		const id = await app.makeNovel("learned", "glossary-novel", "Glossary Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/glossary`);
		await page.getByRole("heading", { name: "Glossary", exact: true }).waitFor();

		const table = page.getByRole("table");
		await table.getByText("Wang Ming").waitFor();
		await table.getByText("Azure Cloud Sect").waitFor();
		expect(await table.getByText("Locked").count()).toBe(2);
		expect(await page.getByRole("button", { name: /^Locked/ }).textContent()).toContain("2");
		await page.getByText("2 entries").waitFor();
		// Source text carries its language, so the right glyphs are used.
		expect(await table.getByText("王明").getAttribute("lang")).toBe("zh");

		await page.getByLabel("Search").fill("王");
		await page.getByText("Showing 1 of 2 entries").waitFor();
		expect(await table.getByText("Azure Cloud Sect").count()).toBe(0);
		await page.waitForURL(/[?&]q=/);

		await page.reload();
		await page.getByText("Showing 1 of 2 entries").waitFor();
		expect(await page.getByLabel("Search").inputValue()).toBe("王");
		expect(await page.getByRole("table").getByText("Wang Ming").count()).toBe(1);

		// A rendering matches too, whatever its case.
		await page.getByLabel("Search").fill("azure");
		await page.getByText("Showing 1 of 2 entries").waitFor();
		await page.getByRole("table").getByText("Azure Cloud Sect").waitFor();
		expect(app.errors).toEqual([]);
	});

	test("the style guide tab shows the file's text", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/glossary-novel/glossary`);
		await page.getByRole("tab", { name: "Style guide" }).click();
		await page.getByRole("tabpanel").getByText("Plain past tense.").waitFor();
		await page.waitForURL(/[?&]tab=style/);
		// Empty tabs say so instead of showing nothing.
		await page.getByRole("tab", { name: /Voices/ }).click();
		await page.getByText(/No voices were learned/).waitFor();
		expect(app.errors).toEqual([]);
	});

	test("before learn, the page says what builds it", async () => {
		const id = await app.makeNovel("aligned", "unlearned-novel", "Unlearned Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/glossary`);
		await page.getByText(/Nothing is learned yet/).waitFor();
		expect(await page.getByRole("table").count()).toBe(0);
	});
});

describe("eval", () => {
	test("an eval started from the page renders its report, and a chapter link opens the reader", async () => {
		const id = await app.makeNovel("prepassed", "eval-novel", "Eval Novel");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/eval`);
		await page.getByText(/No eval yet/).waitFor();

		await page.getByRole("button", { name: "Run eval…" }).click();
		const dialog = page.getByRole("dialog", { name: "Run the eval" });
		await dialog.getByText(`This sends ${HOLDOUT} held-out chapters.`, { exact: false }).waitFor();
		await dialog.getByText("No budget: this run can spend without a cap.").waitFor();
		await dialog.getByRole("button", { name: "Start the eval" }).click();
		await dialog.waitFor({ state: "hidden" });

		// The run panel follows it; the page shows the report when it ends.
		const report = page.getByRole("article", { name: /^Report for run \d+$/ });
		await report.waitFor({ timeout: 30_000 });
		// The cost numbers appear once, in the facts strip; the report's own cost table is dropped.
		await report.getByRole("term").filter({ hasText: "Per chapter" }).waitFor();
		expect(await report.getByText("Per chapter", { exact: true }).count()).toBe(1);
		await report.getByRole("term").filter({ hasText: "The rest of the book" }).waitFor();
		expect(await report.getByRole("heading", { name: "Cost" }).count()).toBe(0);
		// The report's chapter table is rendered as a table, not as markdown text.
		const chapters = report
			.getByRole("table")
			.filter({ has: page.getByRole("columnheader", { name: "chrF" }) });
		await chapters.getByRole("columnheader", { name: "chrF" }).waitFor();
		expect(await chapters.getByRole("row").count()).toBe(HOLDOUT + 1);
		expect(await report.getByText("|---|").count()).toBe(0);
		expect(app.errors).toEqual([]);

		// The link opens what this run saved (its stamp), not whatever the eval row is now.
		const runId = /^Report for run (\d+)$/.exec(
			(await report.getAttribute("aria-label")) ?? "",
		)?.[1];
		const link = report.getByRole("link", { name: "Chapter 9" });
		await report.getByRole("link", { name: "Chapter 10" }).waitFor();
		expect(await link.getAttribute("href")).toBe(`/n/${id}/chapters/9?purpose=eval&run=${runId}`);
		await link.click();
		await page.waitForURL(`${app.url}/n/${id}/chapters/9?purpose=eval&run=${runId}`);
		// The reader opens with the eval translation selected, not the translate one.
		await page
			.getByRole("link", { name: "Eval translation" })
			.and(page.locator("[aria-current=page]"))
			.waitFor();
		// The eval translation of chapter 9 is the fake engine's text for it.
		await page
			.getByText(/On the morning of day 9,/)
			.first()
			.waitFor();
		expect(app.errors).toEqual([]);

		// Paging and the translation tabs keep the eval run (U34).
		const search = () => {
			const params = new URL(page.url()).searchParams;
			return { purpose: params.get("purpose"), run: params.get("run") };
		};
		await page.keyboard.press("ArrowRight");
		await page.waitForURL(/\/chapters\/10\?/);
		expect(search()).toEqual({ purpose: "eval", run: runId ?? null });
		await page.getByRole("link", { name: "Translation", exact: true }).click();
		await page.waitForURL((url) => url.searchParams.get("purpose") === null);
		expect(search()).toEqual({ purpose: null, run: runId ?? null });
		await page.getByRole("link", { name: "Eval translation" }).click();
		await page.waitForURL((url) => url.searchParams.get("purpose") === "eval");
		expect(search()).toEqual({ purpose: "eval", run: runId ?? null });
		// The pager's links keep it too.
		await page
			.getByRole("navigation", { name: "Chapters" })
			.first()
			.getByRole("link", { name: /Chapter 9/ })
			.click();
		await page.waitForURL(/\/chapters\/9\?/);
		expect(search()).toEqual({ purpose: "eval", run: runId ?? null });
		await page
			.getByText(/On the morning of day 9,/)
			.first()
			.waitFor();
		expect(app.errors).toEqual([]);
	});

	test("the eval button waits for learn", async () => {
		const id = await app.makeNovel("aligned", "early-eval", "Early Eval");
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/eval`);
		await page.getByText(/^Learn first/).waitFor();
		expect(await page.getByRole("button", { name: "Run eval…" }).isDisabled()).toBe(true);
	});
});
