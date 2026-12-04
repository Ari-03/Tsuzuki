// The chapter table and the reader in a real browser (DESIGN sections 9 and
// 10; P12): filters and search params, the side-by-side reader, the flagged,
// refused and blocked views, and "Redo" sending only the flagged chapters.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Workspace } from "../../src/core/store.ts";
import type { ChapterNotes, QcFinding, Translation } from "../../src/core/types.ts";
import { ZERO_USAGE } from "../../src/core/types.ts";
import { openWorkspace } from "../../src/store/index.ts";
import { configureRuntime, runtime } from "../src/server/runtime.ts";
import { type App, HARNESS_RAW, startApp } from "./harness.ts";

let app: App;
beforeAll(async () => {
	app = await startApp({ delayMs: 150 });
});
afterAll(async () => {
	await app?.close();
});

const FINDINGS: QcFinding[] = [
	{ severity: "flag", check: "glossary-missing", source: "王明", expected: "Wang Ming" },
	{ severity: "flag", check: "leftover-cjk", samples: ["青云"] },
];

/** Model output that tries to run code; the reader must show it as text. */
const HOSTILE = '<script>window.pwned = 1</script><img src="x" onerror="window.pwned = 1">';

/** A stored row for raw chapter `rawIndex`, as translate (or eval) would save it. */
function row(
	workspace: Workspace,
	rawIndex: number,
	runId: number,
	status: "done" | "flagged" | "refused",
	purpose: Translation["purpose"] = "translate",
	text = `# Chapter ${rawIndex}\n\nMachine text of chapter ${rawIndex}.`,
): Translation {
	const choice = { engine: "claude-api", model: "claude-sonnet-5-5" } as const;
	const base = {
		rawIndex,
		purpose,
		runId,
		...choice,
		requested: { ...choice, effort: "medium", thinking: "adaptive" },
		attempts: 1,
		usage: ZERO_USAGE,
		costUsd: 0.036,
		costIsEstimate: false,
		createdAt: new Date().toISOString(),
		generation: workspace.store.clearance(),
	} as const;
	if (status === "refused") {
		return {
			...base,
			status,
			refusedBy: ["claude-api"],
			unasked: [],
			detail: "The request was declined.",
		};
	}
	return {
		...base,
		status,
		text,
		findings: status === "flagged" ? FINDINGS : [],
		prefixHash: "p",
		promptHash: null,
	};
}

/** Notes that flag raw chapter `rawIndex` for minors, as the prepass would save them. */
function minorsNotes(workspace: Workspace, rawIndex: number): ChapterNotes {
	return {
		rawIndex,
		summary: "",
		terms: [],
		contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
		model: "claude-haiku-5-5",
		generation: workspace.store.clearance(),
		promptHash: null,
	};
}

/** Changes the novel's store directly, as a run would have. */
function edit(id: string, change: (workspace: Workspace, runId: number) => void): void {
	const workspace = openWorkspace(join(app.library, id), { exclusive: "translate" });
	try {
		const runId = workspace.store.startRun("translate");
		change(workspace, runId);
		workspace.store.endRun(runId, "finished");
	} finally {
		workspace.close();
	}
}

// The translate prompts the engine got from `from` on, by raw chapter.
const translatedSince = (from: number) =>
	app.fake.calls
		.slice(from)
		.map((call) => /## Chapter to translate\n\n\D*(\d+)/.exec(call.body)?.[1])
		.filter((n): n is string => n !== undefined)
		.map(Number);

// Rows of the chapter table on the page.
const tableRows = () => app.page.locator("tbody tr");

/**
 * "states": raw 1–10 fan-translated (9 and 10 held out, 9 with an eval row),
 * 11 done (with hostile text), 12 flagged, 13 refused by claude-api, 14
 * flagged for minors by the prepass, 15–30 pending.
 */
const STATES = "states";
// Each filter's label and how many rows it shows.
const EXPECTED: [label: string, rows: number][] = [
	["All", HARNESS_RAW],
	["Done", 1],
	["Flagged", 1],
	["Refused", 1],
	["Blocked", 1],
	["Pending", HARNESS_RAW - 14],
	["Fan-translated", 10],
];

describe("chapters", () => {
	test("each filter shows its count and rows, and survives a reload", async () => {
		await app.makeNovel("prepassed", STATES, "States");
		edit(STATES, (workspace, runId) => {
			const { store } = workspace;
			// Flagged first: losing clean notes raises the generation, which would set aside rows saved before.
			store.saveNotes(minorsNotes(workspace, 14));
			store.saveTranslation(row(workspace, 11, runId, "done", "translate", HOSTILE), []);
			store.saveTranslation(row(workspace, 12, runId, "flagged"), []);
			store.saveTranslation(row(workspace, 13, runId, "refused"), []);
			store.saveTranslation(row(workspace, 9, runId, "done", "eval"), []);
		});
		const { page } = app;
		await page.goto(`${app.url}/n/${STATES}/chapters`);
		await page.getByRole("heading", { name: "Chapters" }).waitFor();
		const filters = page.getByRole("navigation", { name: "Show chapters" });

		for (const [label, expected] of EXPECTED) {
			const chip = filters.getByRole("link", { name: new RegExp(`^${label}`) });
			await chip.click();
			await filters.locator('[aria-current="page"]', { hasText: label }).waitFor();
			expect(await chip.textContent()).toBe(`${label}${expected}`);
			expect(await tableRows().count()).toBe(expected);
		}

		await filters.getByRole("link", { name: /^Flagged/ }).click();
		await page.waitForURL(/filter=flagged/);
		await page.reload();
		await filters.locator('[aria-current="page"]', { hasText: "Flagged" }).waitFor();
		expect(await tableRows().count()).toBe(1);
		expect(await tableRows().first().textContent()).toContain("2 problems");
		await page.getByRole("button", { name: "Redo flagged chapters…" }).waitFor();

		await page.goto(`${app.url}/n/${STATES}/chapters?filter=blocked`);
		const blocked = await tableRows().first().textContent();
		expect(blocked).toContain("Chapter 14");
		expect(blocked).toContain("never sent");
		expect(blocked).not.toContain("第14章");

		// The search is a search param too.
		await page.goto(`${app.url}/n/${STATES}/chapters`);
		await page.getByRole("searchbox").fill("13");
		await page.waitForURL(/q=/);
		await page.reload();
		expect(await page.getByRole("searchbox").inputValue()).toBe("13");
		expect(await tableRows().count()).toBe(1);
		expect(app.errors).toEqual([]);
	});

	test("the reader shows raw, eval and fan text side by side for a paired chapter", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/${STATES}/chapters/9?purpose=eval`);
		const raw = page.getByRole("region", { name: "Raw (Chinese)" });
		await raw.waitFor();
		expect(await raw.locator('div[lang="zh"]').textContent()).toContain("王明");
		const machine = page.getByRole("region", { name: "Eval translation" });
		expect(await machine.textContent()).toContain("Machine text of chapter 9.");
		const fan = page.getByRole("region", { name: "Fan translation" });
		expect(await fan.textContent()).toContain("On the morning of day 9");

		// The switch goes to the translate purpose, where this chapter has no machine text.
		await page.getByRole("link", { name: "Translation", exact: true }).click();
		await page.waitForURL(`${app.url}/n/${STATES}/chapters/9`);
		await page.getByRole("region", { name: "Eval translation" }).waitFor({ state: "detached" });
		await page.getByRole("region", { name: "Fan translation" }).waitFor();

		// → goes to the next chapter.
		await page.keyboard.press("ArrowRight");
		await page.waitForURL(`${app.url}/n/${STATES}/chapters/10`);
		expect(app.errors).toEqual([]);
	});

	test("a flagged chapter shows its problems and a Redo button", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/${STATES}/chapters/12`);
		const found = page.getByRole("region", { name: "What the checks found" });
		await found.getByText("Translated, but the automatic checks found 2 problems.").waitFor();
		await found.getByText('王明 should be rendered as "Wang Ming" but was not').waitFor();
		await found.getByText("untranslated text left in the output: 青云").waitFor();
		await found.getByRole("button", { name: "Redo this chapter…" }).waitFor();
		expect(await page.getByRole("region", { name: "Machine translation" }).textContent()).toContain(
			"Machine text of chapter 12.",
		);
	});

	test("a blocked chapter shows the explanation, no chapter text and no button", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/${STATES}/chapters/14`);
		const reader = page.getByRole("article", { name: "Chapter 14" });
		await reader.getByText("Not translated.").waitFor();
		await reader.getByText(/sexual content involving minors in this chapter/).waitFor();
		expect(await reader.getByRole("button").count()).toBe(0);
		const html = await page.content();
		expect(html).not.toContain("第14天");
		expect(html).not.toContain("第14章");
		expect(await page.getByRole("region", { name: "Raw (Chinese)" }).count()).toBe(0);
	});

	test("a refused chapter offers the other provider only while it is ready", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/${STATES}/chapters/13`);
		const why = page.getByRole("region", { name: "Why this chapter is not translated" });
		await why
			.getByText(/^claude-api declined this chapter\. This is the provider's content policy/)
			.waitFor();
		await why.getByRole("button", { name: "Send to openai-api…" }).waitFor();

		const ready = runtime().engines;
		configureRuntime({
			engines: () => (id) =>
				id === "openai-api"
					? { kind: "unavailable", id, reason: "OPENAI_API_KEY is not set." }
					: ready()(id),
		});
		try {
			await page.reload();
			await why.getByText(/No other provider that has not refused it is set up/).waitFor();
			expect(await why.getByRole("button").count()).toBe(0);
		} finally {
			configureRuntime({ engines: ready });
		}
	});

	test("model output is shown as text and runs nothing", async () => {
		const { page } = app;
		await page.goto(`${app.url}/n/${STATES}/chapters/11`);
		const machine = page.getByRole("region", { name: "Machine translation" });
		await machine.getByText(HOSTILE).waitFor();
		expect(await page.evaluate(() => "pwned" in window)).toBe(false);
		expect(app.errors).toEqual([]);
	});

	test("Redo sends only the flagged chapters again", async () => {
		const id = await app.makeNovel("translated", "redo", "Redo");
		edit(id, (workspace, runId) => {
			for (const n of [12, 15, 20])
				workspace.store.saveTranslation(row(workspace, n, runId, "flagged"), []);
		});
		const { page } = app;

		// One chapter, from the reader.
		await page.goto(`${app.url}/n/${id}/chapters/12`);
		let before = app.fake.calls.length;
		await page.getByRole("button", { name: "Redo this chapter…" }).click();
		let dialog = page.getByRole("dialog", { name: "Redo chapter 12" });
		await dialog.getByText(/^Sends 1 chapter, estimated \$/).waitFor();
		await dialog.getByText(/^No budget: this run can spend without a cap\./).waitFor();
		await dialog.getByRole("button", { name: "Redo the chapter" }).click();
		const end = page.getByRole("region", { name: "Last run" });
		await end.getByText("Translate finished. 1 chapter saved.").waitFor({ timeout: 15_000 });
		expect(translatedSince(before)).toEqual([12]);
		await page
			.getByRole("article", { name: "Chapter 12" })
			.getByText("done", { exact: true })
			.waitFor();

		// The rest, from the table.
		await page.goto(`${app.url}/n/${id}/chapters?filter=flagged`);
		expect(await tableRows().count()).toBe(2);
		before = app.fake.calls.length;
		await page.getByRole("button", { name: "Redo flagged chapters…" }).click();
		dialog = page.getByRole("dialog", { name: "Redo the flagged chapters" });
		await dialog.getByText(/^Sends 2 chapters, estimated \$/).waitFor();
		await dialog.getByRole("button", { name: "Redo 2 chapters" }).click();
		await end.getByText("Translate finished. 2 chapters saved.").waitFor({ timeout: 15_000 });
		expect(translatedSince(before).sort((a, b) => a - b)).toEqual([15, 20]);
		await page.getByText("No chapter is flagged right now.").waitFor();
		expect(app.errors).toEqual([]);
	});

	test("Redo leaves untranslated chapters between the flagged ones alone", async () => {
		// 12 and 15 flagged, 13 and 14 never translated.
		const id = await app.makeNovel("prepassed", "redo-gap", "Redo gap");
		edit(id, (workspace, runId) => {
			for (const n of [12, 15])
				workspace.store.saveTranslation(row(workspace, n, runId, "flagged"), []);
		});
		const { page } = app;
		await page.goto(`${app.url}/n/${id}/chapters?filter=flagged`);
		const before = app.fake.calls.length;
		await page.getByRole("button", { name: "Redo flagged chapters…" }).click();
		const dialog = page.getByRole("dialog", { name: "Redo the flagged chapters" });
		await dialog
			.getByText("Chapters not translated yet are left alone.", { exact: false })
			.waitFor();
		await dialog.getByText(/^Sends 2 chapters, estimated \$/).waitFor();
		await dialog.getByRole("button", { name: "Redo 2 chapters" }).click();
		const end = page.getByRole("region", { name: "Last run" });
		await end.getByText("Translate finished. 2 chapters saved.").waitFor({ timeout: 15_000 });
		expect(translatedSince(before).sort((a, b) => a - b)).toEqual([12, 15]);
		expect(app.errors).toEqual([]);
	});
});
