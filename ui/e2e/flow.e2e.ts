// The whole web UI in one browser session (P15; ACCEPTANCE items 4-19, 33,
// 35, 37 and 42): from an empty library to a downloaded EPUB by following the
// step the pipeline marks next, with a glossary fix, a pause, a resume and a
// stop on the way and a second tab watching the same run. Then two refusals: a POST from
// another origin, and a start while a terminal command holds the novel.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page, Request } from "playwright-core";
import { openWorkspace } from "../../src/store/index.ts";
import { BOOKS, HUMAN } from "../../tests/e2e/helpers.ts";
import { type App, HARNESS_RAW, startApp } from "./harness.ts";

const ID = "flow-novel";
const TITLE = "Flow Novel";
const TO_TRANSLATE = HARNESS_RAW - HUMAN;
/** The rendering the owner gives 青云宗 on the Glossary page. */
const RENAMED = "Blue Cloud Sect";

let app: App;
let sources: string;
// Every server-function POST the app's own page sent, to replay from another origin.
const serverFns: Request[] = [];

beforeAll(async () => {
	// Long enough per call to pause, open a second tab and stop mid-run.
	app = await startApp({ delayMs: 200 });
	app.page.on("request", (request) => {
		if (request.method() === "POST" && request.url().includes("/_serverFn/")) {
			serverFns.push(request);
		}
	});
	sources = mkdtempSync(join(tmpdir(), "tsuzuki-flow-sources-"));
	const book = BOOKS.zh;
	mkdirSync(join(sources, "raw"));
	mkdirSync(join(sources, "human"));
	for (let n = 1; n <= HARNESS_RAW; n++) {
		writeFileSync(join(sources, "raw", `${n}.txt`), [book.title(n), ...book.raw(n)].join("\n\n"));
	}
	for (let n = 1; n <= HUMAN; n++) {
		writeFileSync(
			join(sources, "human", `${n}.txt`),
			[`Chapter ${n}`, ...book.human(n)].join("\n\n"),
		);
	}
});
afterAll(async () => {
	await app?.close();
	if (sources) rmSync(sources, { recursive: true, force: true });
});

/** Opens the novel's pipeline and waits until its buttons work. */
async function pipeline(page: Page) {
	await page.goto(`${app.url}/n/${ID}`);
	await page.locator('section[data-hydrated="true"]').waitFor();
}

/** The step the pipeline marks next, by name; asserts there is at most one. */
async function marked(page: Page): Promise<string | null> {
	const steps = page.locator('li[aria-current="step"]');
	const found = await steps.count();
	expect(found).toBeLessThanOrEqual(1);
	return found === 0 ? null : steps.getAttribute("aria-label");
}

const step = (page: Page, name: string) => page.getByRole("listitem", { name, exact: true });

/** Starts `command` from its step's dialog and waits until the step shows Done. */
async function runStep(page: Page, name: string, button: string, start: string) {
	await step(page, name).getByRole("button", { name: button }).click();
	const dialog = page.getByRole("dialog", { name });
	await dialog.getByRole("button", { name: start }).click();
	await dialog.waitFor({ state: "hidden" });
	await step(page, name).getByText("Done", { exact: true }).waitFor({ timeout: 60_000 });
}

/** Raw chapters the store has a saved translation for. */
function translated(): number[] {
	const workspace = openWorkspace(join(app.library, ID));
	try {
		return workspace.store.listTranslations("translate").map((row) => row.rawIndex);
	} finally {
		workspace.close();
	}
}

/** Raw chapters each translate request after call `from` carried. */
function sentChapters(from: number): number[] {
	return app.fake.calls
		.slice(from)
		.filter((call) => call.purpose === "translate")
		.flatMap((call) => {
			const match = /## Chapter to translate\n\n第(\d+)章/.exec(call.body);
			return match ? [Number(match[1])] : [];
		});
}

const listing = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe("the whole flow", () => {
	test("from an empty library to a downloaded EPUB, following the marked step", async () => {
		const { page } = app;

		// Create.
		await page.goto(`${app.url}/`);
		await page.getByText(/^No novels here yet\./).waitFor();
		await page.getByLabel("Title").fill(TITLE);
		expect(await page.getByLabel("Folder name").inputValue()).toBe(ID);
		await page.getByRole("button", { name: "Create the novel" }).click();
		await page.waitForURL(`${app.url}/n/${ID}/import`);
		await page.getByRole("heading", { name: TITLE }).waitFor();

		// Import both sides: loose files for the raw novel, a folder for the fan translation.
		const rawFiles = readdirSync(join(sources, "raw")).map((name) => join(sources, "raw", name));
		await page.getByLabel("Raw novel: choose files").setInputFiles(rawFiles);
		await page.getByText(`${HARNESS_RAW} files,`).waitFor();
		await page.getByLabel("Fan translation: choose a folder").setInputFiles(join(sources, "human"));
		await page.getByText(`${HUMAN} files,`).waitFor();
		await page.getByRole("button", { name: "Import", exact: true }).click();
		const imported = page.getByRole("region", { name: "Imported" });
		await imported.getByText(`Imported ${HARNESS_RAW} raw chapters, from “第1章”`).waitFor();
		// Fan titles show only once their raw pair is checked, so a first import names them by number.
		await imported
			.getByText(`Imported ${HUMAN} fan-translated chapters, from chapter 1 to chapter ${HUMAN}.`)
			.waitFor();

		// Align: the import result leads to the pairing, which is free.
		await pipeline(page);
		expect(await marked(page)).toBe("Align");
		await step(page, "Align").getByRole("link", { name: "Align" }).click();
		await page.waitForURL(`${app.url}/n/${ID}/align`);
		await page.getByRole("button", { name: "Pair the chapters" }).click();
		await page
			.getByText(`${HUMAN} pairs. Translation starts at raw chapter ${HUMAN + 1}.`)
			.waitFor();

		// Learn, prepass and eval, each from the step the pipeline marks next.
		await pipeline(page);
		expect(await marked(page)).toBe("Learn");
		await runStep(page, "Learn", "Learn…", "Start learning");
		expect(await marked(page)).toBe("Prepass");
		await runStep(page, "Prepass", "Run the prepass…", "Start the prepass");
		expect(await marked(page)).toBe("Eval");
		await runStep(page, "Eval", "Run eval…", "Start the eval");
		expect(await marked(page)).toBe("Translate");

		// The owner renames the sect on the Glossary page; translation uses the new name.
		await page
			.getByRole("navigation", { name: "Novel" })
			.getByRole("link", { name: "Glossary" })
			.click();
		const edit = page.getByRole("button", { name: "Edit 青云宗" });
		await edit.waitFor();
		while (!(await edit.isEnabled())) await Bun.sleep(20);
		await edit.click();
		const editor = page.getByRole("dialog");
		await editor.getByLabel("In English", { exact: true }).fill(RENAMED);
		// Provisional, so the fake engine's old name is a warning, not a flag.
		await editor.getByRole("radio", { name: /^Provisional/ }).check();
		await editor.getByRole("button", { name: "Save" }).click();
		await page.getByText(`Saved. 青云宗 now reads “${RENAMED}”.`).waitFor();
		await pipeline(page);
		expect(await marked(page)).toBe("Translate");

		// Translate one chapter at a time, so the run can be steered.
		const calls = app.fake.calls.length;
		await step(page, "Translate").getByRole("button", { name: "Translate…" }).click();
		const dialog = page.getByRole("dialog", { name: "Translate" });
		await dialog.getByText(new RegExp(`^Sends ${TO_TRANSLATE} chapters, estimated \\$`)).waitFor();
		await dialog.getByLabel("Chapters at once").fill("1");
		await dialog.getByRole("button", { name: "Start translating" }).click();
		await dialog.waitFor({ state: "hidden" });

		const panel = page.getByRole("region", { name: "Run in progress" });
		await panel
			.getByRole("list", { name: "Latest" })
			.getByText(/done, \$/)
			.first()
			.waitFor();
		await panel.getByRole("button", { name: "Pause" }).click();
		await panel.getByText("Paused", { exact: true }).waitFor({ timeout: 15_000 });
		const progress = panel.getByText(new RegExp(`of ${TO_TRANSLATE} chapters$`));
		const pausedAt = await progress.textContent();

		// A second tab, opened mid-run, shows the same run where it is.
		const other = await app.browser.newContext({ viewport: { width: 1024, height: 900 } });
		try {
			const second = await other.newPage();
			const secondErrors: string[] = [];
			second.on("pageerror", (error) => secondErrors.push(error.message));
			await second.goto(`${app.url}/n/${ID}/chapters`);
			const mirror = second.getByRole("region", { name: "Run in progress" });
			await mirror.getByText("Paused", { exact: true }).waitFor();
			expect(await mirror.getByText(new RegExp(`of ${TO_TRANSLATE} chapters$`)).textContent()).toBe(
				pausedAt,
			);

			// Resume in the first tab; the second follows without a reload, and stops the run.
			await panel.getByRole("button", { name: "Resume" }).click();
			await mirror.getByText("Running, 1 chapter in progress").waitFor({ timeout: 15_000 });
			const resumed = mirror.getByText(new RegExp(`of ${TO_TRANSLATE} chapters$`));
			const deadline = Date.now() + 15_000;
			while ((await resumed.textContent()) === pausedAt) {
				if (Date.now() > deadline) throw new Error("the second tab did not follow the run");
				await Bun.sleep(50);
			}
			await mirror.getByText("Running, 1 chapter in progress").waitFor();
			await mirror.getByRole("button", { name: "Stop" }).click();
			const confirm = second.getByRole("dialog", { name: "Stop this run?" });
			await confirm.getByText(/^1 chapter is in progress\. Stopping cuts it off/).waitFor();
			await confirm.getByRole("button", { name: "Stop now" }).click();
			await second
				.getByRole("region", { name: "Last run" })
				.getByText(/^Stopped\./)
				.waitFor({ timeout: 15_000 });
			expect(secondErrors).toEqual([]);
		} finally {
			await other.close();
		}

		// The first tab ends the same way, and says how much was cut off.
		const end = page.getByRole("region", { name: "Last run" });
		await end
			.getByText("Stopped. 1 chapter was cut off; the provider may still bill it.")
			.waitFor({ timeout: 15_000 });
		expect(app.runs.activity(ID)).toBeNull();
		const before = translated();
		expect(before.length).toBeGreaterThan(0);
		expect(before.length).toBeLessThan(TO_TRANSLATE);
		await end.getByRole("button", { name: "Dismiss" }).click();

		// Run again: only what is not saved yet is sent.
		const again = app.fake.calls.length;
		await pipeline(page);
		expect(await marked(page)).toBe("Translate");
		await step(page, "Translate").getByRole("button", { name: "Translate…" }).click();
		await dialog
			.getByText(new RegExp(`^Sends ${TO_TRANSLATE - before.length} chapters, estimated \\$`))
			.waitFor();
		await dialog.getByRole("button", { name: "Start translating" }).click();
		await dialog.waitFor({ state: "hidden" });
		await step(page, "Translate").getByText("Done", { exact: true }).waitFor({ timeout: 60_000 });
		const resent = sentChapters(again).filter((chapter) => before.includes(chapter));
		expect(resent).toEqual([]);
		expect(translated().length).toBe(TO_TRANSLATE);
		expect(sentChapters(calls).every((chapter) => chapter > HUMAN)).toBe(true);
		const prompts = app.fake.calls.slice(calls).filter((call) => call.purpose === "translate");
		expect(prompts.length).toBeGreaterThanOrEqual(TO_TRANSLATE);
		expect(prompts.every((call) => `${call.prefix}${call.body}`.includes(RENAMED))).toBe(true);

		// Export: build and download.
		await page
			.getByRole("navigation", { name: "Novel" })
			.getByRole("link", { name: "Export" })
			.click();
		await page.waitForURL(`${app.url}/n/${ID}/export`);
		const build = page.locator("button:enabled", { hasText: "Build the EPUB" });
		await build.waitFor();
		await build.click();
		await page.getByText(`Built. The EPUB has ${TO_TRANSLATE} chapters.`).waitFor();
		const plate = page.getByRole("region", { name: "The EPUB" });
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			plate.getByRole("link", { name: "Download" }).click(),
		]);
		const bytes = readFileSync(await download.path());
		expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
		expect(download.suggestedFilename()).toEndWith(".epub");
		// Fable 1: the Markdown chapter files, with their folder.
		const markdown = page.getByRole("region", { name: "Markdown chapters" });
		await markdown
			.getByText(new RegExp(`^${TO_TRANSLATE} chapter files, one Markdown file`))
			.waitFor();
		await markdown.getByText(join(app.library, ID, "out", "chapters")).waitFor();

		await pipeline(page);
		expect(await marked(page)).toBeNull();
		await page.getByText(/^Every step is done\./).waitFor();
		expect(app.errors).toEqual([]);
	});

	test("a POST from another origin is refused, to a server function and to the upload", async () => {
		// The page's own "New novel" request, replayed: from the app it would create a novel.
		const create = serverFns.find((request) => request.postData()?.includes(TITLE));
		if (!create) throw new Error("no createNovel request was seen");
		const body = (create.postData() ?? "").replaceAll(TITLE, "Evil").replaceAll(ID, "evil");
		const importsDir = join(app.library, ID, "imports", "raw");
		const importsBefore = listing(importsDir);

		// A page on another origin (another port on the same machine is another origin).
		const hostile = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response("<!doctype html><title>elsewhere</title>", {
					headers: { "content-type": "text/html" },
				}),
		});
		const context = await app.browser.newContext();
		try {
			const page = await context.newPage();
			const statuses: Record<string, number> = {};
			page.on("response", (response) => {
				statuses[new URL(response.url()).pathname] = response.status();
			});
			await page.goto(`http://127.0.0.1:${hostile.port}/`);
			const target = app.url;
			await page.evaluate(
				async ({ target, fn, body, novel }) => {
					// "no-cors" is what a hostile page can send without the server's consent.
					await fetch(`${target}${fn}`, { method: "POST", mode: "no-cors", body });
					const form = new FormData();
					form.append("raw", new File(["第1章\n\nevil"], "evil.txt"));
					await fetch(`${target}/api/novels/${novel}/import`, {
						method: "POST",
						mode: "no-cors",
						body: form,
					});
				},
				{ target, fn: new URL(create.url()).pathname, body, novel: ID },
			);
			expect(statuses[new URL(create.url()).pathname]).toBe(403);
			expect(statuses[`/api/novels/${ID}/import`]).toBe(403);
		} finally {
			await context.close();
			hostile.stop(true);
		}
		expect(existsSync(join(app.library, "evil"))).toBe(false);
		expect(listing(importsDir)).toEqual(importsBefore);

		// The same request from the app's own page goes through, so the refusal above was the origin's.
		const { page } = app;
		await page.goto(`${app.url}/`);
		const status = await page.evaluate(
			async ({ url, headers, body }) =>
				(await fetch(url, { method: "POST", headers, body })).status,
			{
				url: create.url(),
				headers: Object.fromEntries(
					Object.entries(create.headers()).filter(
						([name]) => name.startsWith("x-") || name === "content-type",
					),
				),
				body: body.replaceAll("evil", "control").replaceAll("Evil", "Control"),
			},
		);
		expect(status).toBe(200);
		expect(existsSync(join(app.library, "control", "tsuzuki.json"))).toBe(true);
	});

	test("while a terminal command holds the novel, the page says so and nothing starts", async () => {
		const dir = join(app.library, ID);
		// The test runner's parent: alive, and not this server.
		const lock = { pid: process.ppid, command: "translate", startedAt: new Date().toISOString() };
		writeFileSync(join(dir, "tsuzuki.lock"), `${JSON.stringify(lock)}\n`);
		const configBefore = readFileSync(join(dir, "tsuzuki.json"), "utf8");
		// The banner's clock time is drawn in the browser, so a tab in another time
		// zone than the server (UTC under `bun test`) renders without a hydration error.
		const context = await app.browser.newContext({
			viewport: { width: 1280, height: 900 },
			timezoneId: "Pacific/Auckland",
		});
		const page = await context.newPage();
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		page.on("console", (message) => {
			if (message.type() === "error") errors.push(message.text());
		});
		try {
			await pipeline(page);
			const banner = page.getByText(
				/^A terminal command \(translate, started \d\d:\d\d\) is using this novel\. You can read everything here\./,
			);
			await banner.waitFor();
			// Every start waits, and says why.
			const translate = step(page, "Translate").getByRole("button", { name: "Translate…" });
			expect(await translate.isDisabled()).toBe(true);
			await step(page, "Translate")
				.getByText("Another program is using this novel. Wait until it is done.")
				.waitFor();
			// The server refuses a start with the CLI's own sentence, whatever the page shows.
			await expect(
				app.runs.start(ID, {
					command: "translate",
					range: null,
					limit: null,
					retryFlagged: false,
					retryRefused: false,
					run: {},
				}),
			).rejects.toThrow(
				/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\./,
			);
			// A change the page allows is refused with the same sentence, and changes nothing.
			await page.goto(`${app.url}/n/${ID}/settings`);
			const save = page.locator("button:enabled", { hasText: "Save settings" });
			await save.waitFor();
			await save.click();
			await page
				.getByText(
					/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\./,
				)
				.waitFor();
			expect(readFileSync(join(dir, "tsuzuki.json"), "utf8")).toBe(configBefore);
			expect(app.runs.activity(ID)).toBeNull();
			await banner.waitFor();

			// Once the command is gone, the banner goes within one refresh.
			rmSync(join(dir, "tsuzuki.lock"));
			await banner.waitFor({ state: "detached", timeout: 10_000 });
		} finally {
			rmSync(join(dir, "tsuzuki.lock"), { force: true });
			await context.close();
		}
		expect(errors).toEqual([]);
	});

	test("a terminal command that starts after the page opened shows without a reload", async () => {
		const dir = join(app.library, ID);
		const { page } = app;
		await pipeline(page);
		const banner = page.getByText(
			/^A terminal command \(translate, started \d\d:\d\d\) is using this novel\./,
		);
		expect(await banner.count()).toBe(0);
		const navigations = { count: 0 };
		const count = () => navigations.count++;
		page.on("framenavigated", count);
		try {
			// The test runner's parent: alive, and not this server.
			const lock = { pid: process.ppid, command: "translate", startedAt: new Date().toISOString() };
			writeFileSync(join(dir, "tsuzuki.lock"), `${JSON.stringify(lock)}\n`);
			await banner.waitFor({ timeout: 10_000 });
			await step(page, "Translate")
				.getByText("Another program is using this novel. Wait until it is done.")
				.waitFor();

			rmSync(join(dir, "tsuzuki.lock"));
			await banner.waitFor({ state: "detached", timeout: 10_000 });
			// The page asked for the lock itself; it was never reloaded.
			expect(navigations.count).toBe(0);
		} finally {
			page.off("framenavigated", count);
			rmSync(join(dir, "tsuzuki.lock"), { force: true });
		}
		expect(app.errors).toEqual([]);
	});
});
