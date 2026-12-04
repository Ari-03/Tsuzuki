// Run behavior through the CLI: resume, budget, pausing errors, dry run,
// eval, preconditions, status without keys, and help.

import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import { COMMANDS } from "../../src/cli/main.ts";
import { EngineError } from "../../src/engines/engine.ts";
import { createFakeEngine } from "../../src/engines/fake.ts";
import { NOTES_SCHEMA } from "../../src/knowledge/index.ts";
import {
	fakeEngines,
	HUMAN,
	makeFixtures,
	prepareNovel,
	reply,
	statusJson,
	tsuzuki,
} from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

async function novelWithLearned() {
	const { engines } = fakeEngines("zh");
	const fixtures = await prepareNovel("zh", engines);
	cleanups.push(fixtures.cleanup);
	return fixtures.novel;
}

describe("fake engine marker", () => {
	test("a folder used with TSUZUKI_ENGINE=fake refuses later real-engine commands", async () => {
		const novel = await novelWithLearned();
		const before = process.env.TSUZUKI_ENGINE;
		try {
			process.env.TSUZUKI_ENGINE = "fake";
			expect((await tsuzuki(["translate", "-C", novel], fakeEngines("zh").engines)).code).toBe(0);
			delete process.env.TSUZUKI_ENGINE;
			const { engines, fake } = fakeEngines("zh");
			const real = await tsuzuki(["translate", "-C", novel], engines);
			expect(real.code).toBe(1);
			expect(real.stderr).toContain("TSUZUKI_ENGINE=fake");
			expect(fake.calls).toHaveLength(0);
		} finally {
			if (before === undefined) delete process.env.TSUZUKI_ENGINE;
			else process.env.TSUZUKI_ENGINE = before;
		}
	});

	test("a command that makes no engine call under TSUZUKI_ENGINE=fake does not mark the folder", async () => {
		const { root, novel, cleanup } = await makeFixtures("zh");
		cleanups.push(cleanup);
		const importArgs = [
			"import",
			"-C",
			novel,
			"--raw",
			join(root, "raw"),
			"--human",
			join(root, "human"),
		];
		expect((await tsuzuki(["init", novel, "--lang", "zh", "--title", "T"])).code).toBe(0);
		expect((await tsuzuki(importArgs)).code).toBe(0);
		const before = process.env.TSUZUKI_ENGINE;
		try {
			process.env.TSUZUKI_ENGINE = "fake";
			expect((await tsuzuki(["align", "-C", novel], fakeEngines("zh").engines)).code).toBe(0);
		} finally {
			if (before === undefined) delete process.env.TSUZUKI_ENGINE;
			else process.env.TSUZUKI_ENGINE = before;
		}
		expect((await tsuzuki(["align", "-C", novel])).code).toBe(0);
	});
});

describe("translate runs", () => {
	test("a second run makes no engine calls", async () => {
		const novel = await novelWithLearned();
		const first = fakeEngines("zh");
		expect((await tsuzuki(["translate", "-C", novel], first.engines)).code).toBe(0);
		expect(first.fake.calls.length).toBe(3);
		const second = fakeEngines("zh");
		const again = await tsuzuki(["translate", "-C", novel], second.engines);
		expect(again.code).toBe(0);
		expect(second.fake.calls).toHaveLength(0);
	});

	test("a budget below the estimate pauses with reason budget; a higher --budget finishes", async () => {
		const novel = await novelWithLearned();
		const spent = (await statusJson(novel)).spend.totalUsd;
		const { engines, fake } = fakeEngines("zh");
		const low = await tsuzuki(
			["translate", "-C", novel, "--budget", String(spent + 0.000001)],
			engines,
		);
		expect(low.code).toBe(0);
		expect(low.stdout).toContain("translate paused: budget reached");
		expect(fake.calls).toHaveLength(0);
		expect((await statusJson(novel)).chapters.translate.pending).toBe(3);

		const high = await tsuzuki(["translate", "-C", novel, "--budget", "100"], engines);
		expect(high.code).toBe(0);
		expect(high.stdout).toContain("translate finished: 3 done");
		expect((await statusJson(novel)).chapters.translate.pending).toBe(0);
	});

	test("credit exhausted mid-run pauses in plain words, keeps saved chapters, fails nothing", async () => {
		const novel = await novelWithLearned();
		const { engines } = fakeEngines("zh", (request, call) =>
			call === 0
				? reply("zh", request)
				: {
						kind: "error",
						error: new EngineError("credit-exhausted", "Your credit balance is too low", {
							engine: "claude-api",
						}),
					},
		);
		const run = await tsuzuki(["translate", "-C", novel], engines);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("paused: the provider says the API credit is used up");
		expect(run.stdout).toContain("Your credit balance is too low");
		expect(run.stdout).toContain("failed 0");
		const status = await statusJson(novel);
		expect(status.chapters.translate.done).toBe(1);
		expect(status.chapters.translate.pending).toBe(2);
		expect(readdirSync(join(novel, "out", "chapters"))).toEqual(["0011.md"]);
	});

	test("--dry-run calls nothing and prints an estimated cost", async () => {
		const novel = await novelWithLearned();
		const { engines, fake } = fakeEngines("zh");
		const dry = await tsuzuki(["translate", "-C", novel, "--dry-run"], engines);
		expect(dry.code).toBe(0);
		expect(dry.stdout).toContain("3 chapters to translate");
		expect(dry.stdout).toMatch(/Estimated cost: \$\d/);
		expect(dry.stdout).toContain("## Chapter to translate");
		expect(fake.calls).toHaveLength(0);
	});

	test("--dry-run --budget checks the budget without saving it", async () => {
		const novel = await novelWithLearned();
		const configPath = join(novel, "tsuzuki.json");
		const before = readFileSync(configPath, "utf8");
		const { engines } = fakeEngines("zh");
		const dry = await tsuzuki(["translate", "-C", novel, "--dry-run", "--budget", "42"], engines);
		expect(dry.code).toBe(0);
		expect(readFileSync(configPath, "utf8")).toBe(before);
		const bad = await tsuzuki(["translate", "-C", novel, "--dry-run", "--budget", "x"], engines);
		expect(bad.code).toBe(2);
	});

	test("an invalid --model is a usage error", async () => {
		const novel = await novelWithLearned();
		const { engines } = fakeEngines("zh");
		const bad = await tsuzuki(["translate", "-C", novel, "--model", "gpt-6.2-sol"], engines);
		expect(bad.code).toBe(2);
		expect(bad.stderr).toContain("cannot run on engine claude-api");
	});
});

describe("one command per novel", () => {
	test("a second translate during a run exits 1 without calls; status and export still work", async () => {
		const novel = await novelWithLearned();
		const slow = createFakeEngine({ respond: (request) => reply("zh", request), delayMs: 300 });
		const first = tsuzuki(["translate", "-C", novel, "--concurrency", "1"], () => ({
			kind: "ready",
			engine: slow,
		}));
		// Wait until the run holds the lock and has saved its first chapter, so export has one.
		const lock = join(novel, "tsuzuki.lock");
		const chapters = join(novel, "out", "chapters");
		while (!existsSync(lock) || readdirSync(chapters).length === 0) await Bun.sleep(5);

		const other = fakeEngines("zh");
		const second = await tsuzuki(["translate", "-C", novel], other.engines);
		expect(second.code).toBe(1);
		expect(second.stderr).toMatch(
			/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\. Wait for it, or stop it first\.\n$/,
		);
		expect(other.fake.calls).toHaveLength(0);
		expect((await tsuzuki(["status", "-C", novel])).code).toBe(0);
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		expect((await tsuzuki(["translate", "-C", novel, "--dry-run"], other.engines)).code).toBe(0);
		expect(existsSync(lock)).toBe(true);

		expect((await first).code).toBe(0);
		expect(slow.calls).toHaveLength(3);
		expect(existsSync(lock)).toBe(false);
	});
});

describe("eval", () => {
	test("writes eval/report-<runId>.md and nothing in out/chapters", async () => {
		const novel = await novelWithLearned();
		const { engines, fake } = fakeEngines("zh");
		const run = await tsuzuki(["eval", "-C", novel], engines);
		expect(run.code).toBe(0);
		const reportPath = /Report: (\S+)/.exec(run.stdout)?.[1] ?? "";
		expect(reportPath).toMatch(/eval\/report-\d+\.md$/);
		expect(existsSync(reportPath)).toBe(true);
		expect(fake.calls.every((c) => c.purpose === "eval")).toBe(true);
		expect(readdirSync(join(novel, "out", "chapters"))).toEqual([]);
	});

	test("--judge calls start only within the budget and count in the run's spend", async () => {
		const novel = await novelWithLearned();
		expect((await tsuzuki(["eval", "-C", novel], fakeEngines("zh").engines)).code).toBe(0);
		const spent = (await statusJson(novel)).spend.totalUsd;
		const low = fakeEngines("zh");
		const paused = await tsuzuki(
			["eval", "-C", novel, "--judge", "--budget", String(spent)],
			low.engines,
		);
		expect(paused.code).toBe(0);
		expect(paused.stdout).toContain("eval paused: budget reached");
		expect(low.fake.calls).toHaveLength(0);

		const high = fakeEngines("zh");
		const judged = await tsuzuki(["eval", "-C", novel, "--judge", "--budget", "100"], high.engines);
		expect(high.fake.calls.map((c) => c.purpose)).toEqual(["eval-judge", "eval-judge"]);
		expect(judged.stdout).toContain("eval finished");
		expect(judged.stdout).not.toContain("spent $0.00 this run");
	});
});

describe("export", () => {
	test("a flagged chapter refused on retry loses its old chapter file", async () => {
		const novel = await novelWithLearned();
		const truncated = fakeEngines("zh", (request) => {
			const ok = reply("zh", request);
			return request.purpose === "translate" && ok.kind === "ok" && request.body.includes("第11章")
				? { kind: "truncated", text: ok.text }
				: ok;
		});
		expect((await tsuzuki(["translate", "-C", novel], truncated.engines)).code).toBe(0);
		const file = join(novel, "out", "chapters", "0011.md");
		expect(existsSync(file)).toBe(true);

		const refusing = fakeEngines("zh", () => ({ kind: "refusal" }));
		const retry = await tsuzuki(["translate", "-C", novel, "--retry-flagged"], refusing.engines);
		expect(retry.stdout).toContain("refused 1");
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		expect(existsSync(file)).toBe(false);
	});

	test("reimported raw chapters lose their stale chapter files and EPUB", async () => {
		const { engines } = fakeEngines("zh");
		const { root, novel, cleanup } = await prepareNovel("zh", engines);
		cleanups.push(cleanup);
		expect((await tsuzuki(["translate", "-C", novel], engines)).code).toBe(0);
		const chapters = join(novel, "out", "chapters");
		const epub = () => readdirSync(join(novel, "out")).filter((f) => f.endsWith(".epub"));
		expect(readdirSync(chapters)).toHaveLength(3);
		expect(epub()).toHaveLength(1);

		for (const n of [11, 12, 13]) appendFileSync(join(root, "raw", `${n}.txt`), "\n\n改。");
		expect((await tsuzuki(["import", "-C", novel, "--raw", join(root, "raw")])).code).toBe(0);
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(1);
		expect(readdirSync(chapters)).toEqual([]);
		expect(epub()).toEqual([]);
	});

	test("a file the chapter writer cannot produce survives export", async () => {
		const novel = await novelWithLearned();
		const { engines } = fakeEngines("zh");
		expect((await tsuzuki(["translate", "-C", novel], engines)).code).toBe(0);
		const own = join(novel, "out", "chapters", "1.md");
		writeFileSync(own, "# My notes\n");
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		expect(existsSync(own)).toBe(true);
	});

	test("a chapter the provider blocked for minors says so in the EPUB, not that the prepass caught it", async () => {
		const novel = await novelWithLearned();
		const blocking = fakeEngines("zh", (request) =>
			request.purpose === "translate" && request.body.includes("第11章")
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request),
		);
		expect((await tsuzuki(["translate", "-C", novel], blocking.engines)).code).toBe(0);
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		const epubFile = readdirSync(join(novel, "out")).find((f) => f.endsWith(".epub")) ?? "";
		const epub = await Epub.from(join(novel, "out", epubFile), { readonly: true });
		try {
			const spine = await epub.getSpineItems();
			const first = spine[0] ? await epub.readItemContents(spine[0].id, "utf-8") : "";
			expect(first).toContain("the model declined it");
			expect(first).not.toContain("prepass");
		} finally {
			epub.discardAndClose();
		}
	});
});

describe("export --with-human", () => {
	test("an untranslated chapter right after the human ones gets a placeholder", async () => {
		const novel = await novelWithLearned();
		const { engines } = fakeEngines("zh");
		expect(
			(await tsuzuki(["translate", "-C", novel, "--from", "12", "--to", "12"], engines)).code,
		).toBe(0);
		expect((await tsuzuki(["export", "-C", novel, "--with-human"])).code).toBe(0);
		const texts = await epubTexts(novel);
		expect(texts).toHaveLength(HUMAN + 2);
		expect(texts[HUMAN]).toContain("Chapter 11 is not translated yet.");
	});
});

describe("learn", () => {
	test("a failed job is reported with its label and error when finish throws", async () => {
		const { root, novel, cleanup } = await makeFixtures("zh");
		cleanups.push(cleanup);
		const setup = fakeEngines("zh");
		const steps = [
			["init", novel, "--lang", "zh", "--title", "T"],
			["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
			["align", "-C", novel],
		];
		for (const args of steps) expect((await tsuzuki(args, setup.engines)).code).toBe(0);
		// Chapter 1's check gets bad JSON (a failure); every other training chapter is flagged.
		const { engines } = fakeEngines("zh", (request) => {
			if (request.json !== NOTES_SCHEMA) return reply("zh", request);
			if (request.body.startsWith("Chapter 1:")) return { kind: "ok", text: "not json" };
			return {
				kind: "ok",
				text: JSON.stringify({
					summary: "",
					terms: [],
					contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
				}),
			};
		});
		const learn = await tsuzuki(["learn", "-C", novel, "--holdout", "2"], engines);
		expect(learn.code).toBe(1);
		expect(learn.stderr).toContain("Every aligned pair to learn from is blocked");
		expect(learn.stdout).toContain("failed: raw 1 = human 1:");
	});
});

// The text of every spine item of the novel's EPUB, in order.
async function epubTexts(novel: string): Promise<string[]> {
	const epubFile = readdirSync(join(novel, "out")).find((f) => f.endsWith(".epub")) ?? "";
	const epub = await Epub.from(join(novel, "out", epubFile), { readonly: true });
	try {
		const spine = await epub.getSpineItems();
		return await Promise.all(spine.map((item) => epub.readItemContents(item.id, "utf-8")));
	} finally {
		epub.discardAndClose();
	}
}

describe("content check", () => {
	test("a refused check is billed once, never asked again, blocks the chapter and has a placeholder", async () => {
		const refusing = fakeEngines("zh", (request) =>
			request.json === NOTES_SCHEMA && request.body.startsWith("Chapter 12:")
				? { kind: "refusal" }
				: reply("zh", request),
		);
		const { novel, cleanup } = await prepareNovel("zh", refusing.engines);
		cleanups.push(cleanup);
		const checks = (calls: typeof refusing.fake.calls) =>
			calls.filter((c) => c.json === NOTES_SCHEMA && c.body.startsWith("Chapter 12:"));
		expect(checks(refusing.fake.calls)).toHaveLength(1);

		const again = fakeEngines("zh");
		const prepass = await tsuzuki(["prepass", "-C", novel], again.engines);
		expect(prepass.code).toBe(0);
		expect(again.fake.calls).toHaveLength(0);

		const translate = await tsuzuki(["translate", "-C", novel], again.engines);
		expect(translate.stdout).toContain("translate finished: 2 done");
		expect(translate.stdout).toContain("blocked 1");
		expect(again.fake.calls.some((c) => c.body.includes("第12章"))).toBe(false);

		const report = await tsuzuki(["status", "-C", novel, "--json"]);
		const rows: { purpose: string; calls: number }[] = JSON.parse(report.stdout).spend.rows;
		const notesCalls = refusing.fake.calls.filter((c) => c.json === NOTES_SCHEMA).length;
		expect(rows.find((r) => r.purpose === "prepass")?.calls).toBe(notesCalls);

		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		const texts = await epubTexts(novel);
		expect(texts).toHaveLength(3);
		expect(texts[1]).toContain(
			"Chapter 12 is not translated: the content check was refused, so it was not sent.",
		);
	});

	test("a failed check prints the job and its error; export marks the gap", async () => {
		const failing = fakeEngines("zh", (request) =>
			request.json === NOTES_SCHEMA && request.body.startsWith("Chapter 12:")
				? { kind: "ok", text: "not json" }
				: reply("zh", request),
		);
		const { novel, cleanup } = await prepareNovel("zh", failing.engines);
		cleanups.push(cleanup);
		const prepass = await tsuzuki(["prepass", "-C", novel], failing.engines);
		expect(prepass.stdout).toContain("failed 1");
		expect(prepass.stdout).toContain("failed: 12 第12章: reply is not valid JSON");

		expect((await tsuzuki(["translate", "-C", novel], failing.engines)).code).toBe(0);
		const texts = await epubTexts(novel);
		expect(texts).toHaveLength(3);
		expect(texts[1]).toContain("Chapter 12 is not translated yet.");
	});
});

describe("preconditions", () => {
	test("commands in the wrong order exit 1 and name the command to run first", async () => {
		const { root, novel, cleanup } = await makeFixtures("zh");
		cleanups.push(cleanup);
		const { engines } = fakeEngines("zh");
		const expectFirst = async (args: string[], first: string) => {
			const result = await tsuzuki(args, engines);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain(first);
		};
		await expectFirst(["status", "-C", novel], "tsuzuki init");
		expect((await tsuzuki(["init", novel, "--lang", "zh"], engines)).code).toBe(0);
		await expectFirst(["align", "-C", novel], "tsuzuki import");
		await expectFirst(["learn", "-C", novel], "tsuzuki align");
		await expectFirst(["prepass", "-C", novel], "tsuzuki learn");
		await expectFirst(["translate", "-C", novel], "tsuzuki learn");
		await expectFirst(["eval", "-C", novel], "tsuzuki learn");
		await expectFirst(["export", "-C", novel], "tsuzuki translate");
		const raw = await tsuzuki(["import", "-C", novel, "--raw", join(root, "raw")], engines);
		expect(raw.code).toBe(0);
		await expectFirst(["align", "-C", novel], "tsuzuki import");
	});
});

describe("status", () => {
	test("with no API keys reports openai-api unavailable and returns 0", async () => {
		const { novel, cleanup } = await makeFixtures("ko");
		cleanups.push(cleanup);
		expect((await tsuzuki(["init", novel, "--lang", "ko"])).code).toBe(0);
		const saved = process.env.OPENAI_API_KEY;
		delete process.env.OPENAI_API_KEY;
		try {
			const report = await statusJson(novel);
			const openai = report.engines.find((e) => e.id === "openai-api");
			expect(openai?.available).toBe(false);
			expect(openai?.reason).toContain("OPENAI_API_KEY");
			const text = await tsuzuki(["status", "-C", novel]);
			expect(text.code).toBe(0);
			expect(text.stdout).toContain("openai-api: unavailable");
		} finally {
			if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
		}
	});
});

describe("help and usage", () => {
	test("--help lists all nine commands", async () => {
		const help = await tsuzuki(["--help"]);
		expect(help.code).toBe(0);
		expect(COMMANDS).toHaveLength(9);
		for (const command of COMMANDS) expect(help.stdout).toContain(`  ${command.name}`);
	});

	test("every command has --help", async () => {
		for (const command of COMMANDS) {
			const help = await tsuzuki([command.name, "--help"]);
			expect(help.code).toBe(0);
			expect(help.stdout).toStartWith(`Usage: tsuzuki ${command.name}`);
		}
	});

	test("an unknown command or flag exits 2", async () => {
		expect((await tsuzuki(["frobnicate"])).code).toBe(2);
		const flag = await tsuzuki(["status", "--nope"]);
		expect(flag.code).toBe(2);
		expect(flag.stderr).toContain("Usage: tsuzuki status");
	});
});
