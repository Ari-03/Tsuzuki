// Glossary editing in a real browser (P16): a changed rendering is saved as
// set by the owner and is still there after a reload; a new term can be added
// and deleted again; an open edit of a term hidden since closes with its
// draft (U39); an open edit of a term Learn rebuilt shows the rebuilt term
// and never saves the old draft over it (U56); nothing is sent to an engine.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Locator } from "playwright-core";
import { HOLDOUT_META_KEY } from "../../src/app/index.ts";
import { openWorkspace } from "../../src/store/index.ts";
import { GLOSSARY_REFUSALS } from "../src/shared/words-glossary-edit.ts";
import { type App, startApp } from "./harness.ts";

// Waits until the page is live and `button` can be clicked: an early click does nothing.
async function live(button: Locator) {
	await button.waitFor();
	while (!(await button.isEnabled())) await Bun.sleep(20);
}

let app: App;
beforeAll(async () => {
	app = await startApp({ delayMs: 60 });
});
afterAll(async () => {
	await app?.close();
});

test("editing a rendering shows it after a reload, as set by you", async () => {
	const id = await app.makeNovel("learned", "edit-novel", "Edit Novel");
	const { page } = app;
	const calls = app.fake.calls.length;
	await page.goto(`${app.url}/n/${id}/glossary`);
	const table = page.getByRole("table");
	await table.getByText("Wang Ming").waitFor();

	const edit = page.getByRole("button", { name: "Edit 王明" });
	await live(edit);
	await edit.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByText(/learned this term from the chapters/).waitFor();
	await dialog.getByLabel("In English", { exact: true }).fill("Ming Wang");
	await dialog.getByLabel("Also accepted in English").fill("Ming\nWang");
	await dialog.getByRole("button", { name: "Save" }).click();
	await page.getByText("Saved. 王明 now reads “Ming Wang”.").waitFor();
	expect(await dialog.isVisible()).toBe(false);

	await page.reload();
	const row = page.getByRole("row", { name: /王明/ });
	await row.getByText("Ming Wang").waitFor();
	expect(await row.textContent()).toContain("Set by you");
	expect(await row.textContent()).toContain("Ming, Wang");
	expect(await page.getByRole("table").getByText("Wang Ming").count()).toBe(0);
	expect(app.fake.calls.length).toBe(calls);
	expect(app.errors).toEqual([]);
});

test("a new term can be added, and deleted again after a confirmation", async () => {
	const { page } = app;
	await page.goto(`${app.url}/n/edit-novel/glossary`);
	const add = page.getByRole("button", { name: "Add a term…" });
	await live(add);
	await add.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("As written in the raw chapters").fill("师父");
	await dialog.getByLabel("In English", { exact: true }).fill("Master");
	await dialog.getByLabel("Kind").selectOption("title");
	await dialog.getByRole("button", { name: "Add" }).click();
	await page.getByText("Saved. 师父 now reads “Master”.").waitFor();
	await page.getByRole("table").getByText("Master", { exact: true }).waitFor();
	await page.getByText("3 entries").waitFor();

	// Adding it twice is refused, and the dialog stays open with the reason.
	await add.click();
	await dialog.getByLabel("As written in the raw chapters").fill("师父");
	await dialog.getByLabel("In English", { exact: true }).fill("Teacher");
	await dialog.getByRole("button", { name: "Add" }).click();
	await dialog.getByText("师父 is already in the glossary. Change that entry instead.").waitFor();
	// A refusal is the dialog's sentence, not a failed task in the run panel.
	expect(await page.getByText("Failed", { exact: true }).count()).toBe(0);
	await dialog.getByRole("button", { name: "Cancel" }).click();

	await page.getByRole("button", { name: "Edit 师父" }).click();
	await dialog.getByRole("button", { name: "Delete…" }).click();
	await dialog.getByText(/Delete 师父 from the glossary\?/).waitFor();
	await dialog.getByRole("button", { name: "Delete", exact: true }).click();
	await page.getByText("师父 is no longer in the glossary.").waitFor();
	await page.getByText("2 entries").waitFor();
	// A learned term offers no delete.
	await page.getByRole("button", { name: "Edit 青云宗" }).click();
	await dialog.getByLabel("In English", { exact: true }).waitFor();
	expect(await dialog.getByRole("button", { name: "Delete…" }).count()).toBe(0);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	expect(app.errors).toEqual([]);
});

test("U39: an open edit of a learned term closes, draft and all, once a raise hides the term", async () => {
	const id = await app.makeNovel("learned", "hidden-edit", "Hidden Edit");
	const { page } = app;
	await page.goto(`${app.url}/n/${id}/glossary`);
	const edit = page.getByRole("button", { name: "Edit 青云宗" });
	await live(edit);
	await edit.click();
	const dialog = page.getByRole("dialog");
	const draft = "A draft rendering";
	await dialog.getByLabel("In English", { exact: true }).fill(draft);

	// A terminal command changes the holdout, which raises the generation: learned terms are hidden.
	const workspace = openWorkspace(join(app.library, id), { exclusive: "learn" });
	try {
		const from = Number(workspace.store.getMeta(HOLDOUT_META_KEY));
		workspace.store.setHoldout(from - 1);
	} finally {
		workspace.close();
	}
	await page
		.getByRole("button", { name: "Edit 青云宗" })
		.waitFor({ state: "detached", timeout: 10_000 });
	await dialog.waitFor({ state: "detached" });
	const text = await page.content();
	expect(text).not.toContain("青云宗");
	expect(text).not.toContain(draft);
	expect(app.errors).toEqual([]);
});

// What Learn does to 王明 when it rebuilds the bundle in another process: a new rendering, same stamp.
function rebuildWang(dir: string) {
	const workspace = openWorkspace(dir, { exclusive: "learn" });
	try {
		const learned = workspace.loadLearned();
		if (!learned) throw new Error("nothing learned");
		const entries = learned.glossary.entries.map((entry) =>
			entry.source === "王明" ? { ...entry, rendering: "Wang the Rebuilt" } : entry,
		);
		workspace.saveLearned(
			{ glossary: { ...learned.glossary, entries } },
			workspace.store.clearance(),
		);
	} finally {
		workspace.close();
	}
}

// The glossary entry for 王明 as it is on disk.
function wangOnDisk(dir: string) {
	const workspace = openWorkspace(dir);
	try {
		return workspace.loadLearned()?.glossary.entries.find((entry) => entry.source === "王明");
	} finally {
		workspace.close();
	}
}

test("U56: an open edit of a term Learn rebuilds shows the rebuilt term and says why", async () => {
	const id = await app.makeNovel("learned", "rebuilt-edit", "Rebuilt Edit");
	const { page } = app;
	await page.goto(`${app.url}/n/${id}/glossary`);
	const edit = page.getByRole("button", { name: "Edit 王明" });
	await live(edit);
	await edit.click();
	const dialog = page.getByRole("dialog");
	const rendering = dialog.getByLabel("In English", { exact: true });
	await rendering.fill("A draft rendering");

	rebuildWang(join(app.library, id));
	await dialog.getByText(GLOSSARY_REFUSALS.changed).waitFor({ timeout: 10_000 });
	expect(await rendering.inputValue()).toBe("Wang the Rebuilt");

	// A change made now saves over the rebuilt entry.
	await rendering.fill("Ming Wang");
	await dialog.getByRole("button", { name: "Save" }).click();
	await page.getByText("Saved. 王明 now reads “Ming Wang”.").waitFor();
	expect(wangOnDisk(join(app.library, id))).toMatchObject({
		rendering: "Ming Wang",
		origin: "manual",
	});
	expect(app.errors).toEqual([]);
});

test("U56: a Save sent before the page heard of the rebuild is refused, and the dialog shows the rebuilt term", async () => {
	const id = await app.makeNovel("learned", "rebuilt-race", "Rebuilt Race");
	const { page } = app;
	await page.goto(`${app.url}/n/${id}/glossary`);
	const edit = page.getByRole("button", { name: "Edit 王明" });
	await live(edit);
	await edit.click();
	const dialog = page.getByRole("dialog");
	const rendering = dialog.getByLabel("In English", { exact: true });
	await rendering.fill("A draft rendering");

	rebuildWang(join(app.library, id));
	await dialog.getByRole("button", { name: "Save" }).click();
	await dialog.getByText(GLOSSARY_REFUSALS.changed).waitFor({ timeout: 10_000 });
	expect(await rendering.inputValue()).toBe("Wang the Rebuilt");
	expect(wangOnDisk(join(app.library, id))).toMatchObject({
		rendering: "Wang the Rebuilt",
		origin: "human",
	});
	expect(await page.getByText(/now reads “A draft rendering”/).count()).toBe(0);
	expect(app.errors).toEqual([]);
});
