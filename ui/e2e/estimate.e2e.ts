// Amounts priced by estimate in a real browser (U35): with an engine whose
// dollars are an API-equivalent estimate (`claude-plan`), the run panel's job
// feed, the eval dialog's budget line and the eval report's cost facts all
// carry the `~` marker.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openWorkspace } from "../../src/store/index.ts";
import { type App, startApp } from "./harness.ts";

let app: App;
beforeAll(async () => {
	// Slow enough that the feed can be read while the eval runs.
	app = await startApp({ delayMs: 600, engineId: "claude-plan" });
});
afterAll(async () => {
	await app?.close();
});

describe("estimated prices", () => {
	test("the job feed, the eval budget line and the eval cost facts show ~", async () => {
		const id = await app.makeNovel("prepassed", "estimates", "Estimates");
		// A budget, so the eval dialog's budget line names the spend.
		const workspace = openWorkspace(join(app.library, id), { exclusive: "test" });
		try {
			workspace.saveConfig({ ...workspace.config, budgetUsd: 50 });
		} finally {
			workspace.close();
		}
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/eval`);
		await page.getByText(/No eval yet/).waitFor();

		await page.getByRole("button", { name: "Run eval…" }).click();
		const dialog = page.getByRole("dialog", { name: "Run the eval" });
		await dialog.getByText(/^This sends \d+ held-out chapters?\./).waitFor();
		await dialog.getByRole("button", { name: "Start the eval" }).click();
		await dialog.waitFor({ state: "hidden" });

		// Each saved chapter in the feed carries the marker.
		const panel = page.getByRole("region", { name: "Run in progress" });
		await panel
			.getByRole("list", { name: "Latest" })
			.getByText(/^done, ~\$/)
			.first()
			.waitFor({ timeout: 15_000 });

		// So do the report's cost facts, from the published record.
		const report = page.getByRole("article", { name: /^Report for run \d+$/ });
		await report.waitFor({ timeout: 30_000 });
		const perChapter = report.locator("dt", { hasText: "Per chapter" }).locator("+ dd");
		expect(await perChapter.textContent()).toMatch(/^~\$/);

		// And the spend in the next eval's budget line.
		await page.getByRole("button", { name: "Run eval…" }).click();
		await dialog
			.getByText(/^Budget: \$50\.00 for this novel in total, ~\$[\d.]+ spent so far\.$/)
			.waitFor();
		await dialog.getByRole("button", { name: "Cancel" }).click();
		expect(app.errors).toEqual([]);
	});
});
