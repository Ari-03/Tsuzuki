// Run behavior through the CLI: resume, budget, pausing errors, dry run,
// eval, preconditions, status without keys, and help.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import { COMMANDS } from "../../src/cli/main.ts";
import { DEFAULT_CONFIG } from "../../src/core/types.ts";
import { EngineError, type EngineProvider, type EngineRequest } from "../../src/engines/engine.ts";
import { createFakeEngine } from "../../src/engines/fake.ts";
import { NOTES_SCHEMA } from "../../src/knowledge/index.ts";
import { NEEDS_UPGRADE } from "../../src/store/index.ts";
import {
	BOOKS,
	fakeEngines,
	HOLDOUT,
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
			// Commands that send nothing still work there, including one that saves a setting.
			expect((await tsuzuki(["export", "-C", novel, "--with-human"])).code).toBe(0);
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

	test("a clearance change on a TTY ends the run paused, says what to run, and exits 0", async () => {
		const novel = await novelWithLearned();
		// The first chapter is refused naming minors, which flags its notes and raises the
		// generation; the gate then rejects every later attempt.
		const { engines, fake } = fakeEngines("zh", (request) =>
			request.purpose === "translate" && request.body.includes("第11章")
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request),
		);
		const run = await tsuzuki(["translate", "-C", novel], engines, true);
		expect(run.code).toBe(0);
		const sentence =
			"translate paused: raw chapter 11 was flagged for sexual content involving minors. What was learned and noted before that is out of date and is not sent. Run `tsuzuki learn`, then `tsuzuki prepass`, then run this command again.";
		expect(run.stdout.split(sentence)).toHaveLength(2);
		expect(fake.calls.filter((c) => c.purpose === "translate")).toHaveLength(1);
		const status = await tsuzuki(["status", "-C", novel]);
		expect(status.stdout).toContain("Last run: translate #");
		expect(status.stdout).toMatch(/Last run: translate #\d+, paused/);
		expect(status.stdout).toContain(
			"Learned data: out of date (raw chapter 11 was flagged for sexual content involving minors). Run tsuzuki learn, then tsuzuki prepass.",
		);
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
	test("a second translate or a bare export during a run exits 1 without calls; status still works", async () => {
		const novel = await novelWithLearned();
		// Set in `finally`: the run's next call fails with a pausing error, so a failed
		// expectation ends the run before afterEach removes its folder.
		const halt = { now: false };
		const slow = createFakeEngine({
			respond: (request) =>
				halt.now
					? {
							kind: "error",
							error: new EngineError("auth", "Stopped by the test.", { engine: "claude-api" }),
						}
					: reply("zh", request),
			delayMs: 300,
		});
		const first = tsuzuki(["translate", "-C", novel, "--concurrency", "1"], () => ({
			kind: "ready",
			engine: slow,
		}));
		try {
			// Wait until the run holds the lock and has saved its first chapter.
			const lock = join(novel, "tsuzuki.lock");
			const chapters = join(novel, "out", "chapters");
			while (!existsSync(lock) || readdirSync(chapters).length === 0) await Bun.sleep(5);

			const busy =
				/^Another tsuzuki command \(translate, started \d\d:\d\d\) is using this novel\. Wait for it, or stop it first\.\n$/;
			const other = fakeEngines("zh");
			const second = await tsuzuki(["translate", "-C", novel], other.engines);
			expect(second.code).toBe(1);
			expect(second.stderr).toMatch(busy);
			expect(other.fake.calls).toHaveLength(0);
			// Export takes the lock too, so it cannot publish an EPUB the run withdraws (U38).
			const exported = await tsuzuki(["export", "-C", novel]);
			expect(exported.code).toBe(1);
			expect(exported.stderr).toMatch(busy);
			expect((await tsuzuki(["status", "-C", novel])).code).toBe(0);
			expect((await tsuzuki(["translate", "-C", novel, "--dry-run"], other.engines)).code).toBe(0);
			expect(existsSync(lock)).toBe(true);

			expect((await first).code).toBe(0);
			expect(slow.calls).toHaveLength(3);
			expect(existsSync(lock)).toBe(false);
		} finally {
			halt.now = true;
			await first;
		}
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

	test("an export refused because nothing is translated keeps the saved --with-human choice", async () => {
		const novel = await novelWithLearned();
		const saved = () =>
			JSON.parse(readFileSync(join(novel, "tsuzuki.json"), "utf8")).export.withHuman;
		expect(saved()).toBe(false);
		const result = await tsuzuki(["export", "--with-human", "-C", novel]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Nothing translated yet");
		expect(saved()).toBe(false);
	});

	test("a chapter the provider blocked for minors says so in the EPUB, not that the prepass caught it", async () => {
		const novel = await novelWithLearned();
		const blocking = fakeEngines("zh", (request) =>
			request.purpose === "translate" && request.body.includes("第11章")
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request),
		);
		expect((await tsuzuki(["translate", "-C", novel], blocking.engines)).code).toBe(0);
		// The refusal paused the run before anything was translated.
		expect((await tsuzuki(["export", "-C", novel])).stderr).toContain("Nothing translated yet");
		for (const step of [["learn", "--holdout", String(HOLDOUT)], ["prepass"], ["translate"]]) {
			const [command = "", ...rest] = step;
			expect((await tsuzuki([command, "-C", novel, ...rest], blocking.engines)).code).toBe(0);
		}
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		const epubFile = readdirSync(join(novel, "out")).find((f) => f.endsWith(".epub")) ?? "";
		const epub = await Epub.from(join(novel, "out", epubFile), { readonly: true });
		try {
			const spine = await epub.getSpineItems();
			const first = spine[0] ? await epub.readItemContents(spine[0].id, "utf-8") : "";
			expect(first).toContain("Chapter 11 is not translated");
			expect(first).toContain("sexual content involving minors");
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

describe("remembered --with-human", () => {
	test("translate keeps the human chapters after export --with-human, until --no-with-human", async () => {
		const novel = await novelWithLearned();
		const { engines } = fakeEngines("zh");
		const translate = (...args: string[]) => tsuzuki(["translate", "-C", novel, ...args], engines);
		expect((await translate("--from", "11", "--to", "11")).code).toBe(0);
		expect(await epubTexts(novel)).toHaveLength(1);
		expect((await tsuzuki(["export", "-C", novel, "--with-human"])).code).toBe(0);
		const saved = () => JSON.parse(readFileSync(join(novel, "tsuzuki.json"), "utf8")).export;
		expect(saved()).toEqual({ withHuman: true });

		expect((await translate()).code).toBe(0);
		expect(await epubTexts(novel)).toHaveLength(HUMAN + 3);
		expect((await tsuzuki(["export", "-C", novel])).code).toBe(0);
		expect(await epubTexts(novel)).toHaveLength(HUMAN + 3);

		expect((await tsuzuki(["export", "-C", novel, "--no-with-human"])).code).toBe(0);
		expect(saved()).toEqual({ withHuman: false });
		expect((await translate()).code).toBe(0);
		expect(await epubTexts(novel)).toHaveLength(3);
	});
});

// Serves each fake as its own engine id; every other engine is unavailable.
const only =
	(...fakes: ReturnType<typeof createFakeEngine>[]): EngineProvider =>
	(id) => {
		const engine = fakes.find((f) => f.id === id);
		return engine ? { kind: "ready", engine } : { kind: "unavailable", id, reason: "no key" };
	};

describe("translate --retry-refused", () => {
	test("sends a chapter claude-api refused to openai-api once it is set up, and nothing else", async () => {
		const novel = await novelWithLearned();
		const claude = createFakeEngine({
			id: "claude-api",
			respond: (request) =>
				request.purpose === "translate" && request.body.includes("第11章")
					? { kind: "refusal" }
					: reply("zh", request),
		});
		const first = await tsuzuki(["translate", "-C", novel], only(claude));
		expect(first.stdout).toContain("refused 1");
		const dry = async (engines: EngineProvider, ...args: string[]) =>
			(await tsuzuki(["translate", "-C", novel, "--dry-run", ...args], engines)).stdout;
		expect(await dry(only(claude), "--retry-refused")).toContain("Dry run: 0 chapters");

		const openai = createFakeEngine({ id: "openai-api", respond: (r) => reply("zh", r) });
		const both = only(claude, openai);
		expect(await dry(both)).toContain("Dry run: 0 chapters");
		const retryDry = await dry(both, "--retry-refused");
		expect(retryDry).toContain("Dry run: 1 chapters");
		expect(retryDry).toContain("Refused before: 11");

		const claudeCalls = claude.calls.length;
		const retry = await tsuzuki(["translate", "-C", novel, "--retry-refused"], both);
		expect(retry.code).toBe(0);
		expect(claude.calls).toHaveLength(claudeCalls);
		expect(openai.calls).toHaveLength(1);
		expect((await statusJson(novel, both)).chapters.translate.done).toBe(3);

		const help = await tsuzuki(["translate", "--help"]);
		expect(help.stdout).toContain("--retry-refused");
	});
});

describe("init --provider", () => {
	test("openai writes OpenAI blocks with Claude as fallback; a missing key names it and the flag", async () => {
		const { root, novel, cleanup } = await makeFixtures("zh");
		cleanups.push(cleanup);
		expect((await tsuzuki(["init", novel, "--lang", "zh", "--provider", "openai"])).code).toBe(0);
		const config = JSON.parse(readFileSync(join(novel, "tsuzuki.json"), "utf8"));
		expect(config.translate).toEqual({
			engine: "openai-api",
			model: "gpt-6.2-sol",
			effort: "medium",
			thinking: "adaptive",
		});
		expect(config.cheap).toEqual({
			engine: "openai-api",
			model: "gpt-6-luna",
			effort: "low",
			thinking: "off",
		});
		expect(config.fallback).toEqual({
			engine: "claude-api",
			model: "claude-sonnet-5-5",
			effort: "medium",
			thinking: "adaptive",
		});
		expect(config.export).toEqual({ withHuman: false });

		const human = join(root, "human");
		expect(
			(await tsuzuki(["import", "-C", novel, "--raw", join(root, "raw"), "--human", human])).code,
		).toBe(0);
		expect((await tsuzuki(["align", "-C", novel])).code).toBe(0);
		const learn = await tsuzuki(["learn", "-C", novel], only());
		expect(learn.code).toBe(1);
		expect(learn.stderr).toContain(
			"Engine openai-api is unavailable (no key). Set OPENAI_API_KEY.",
		);
		expect(learn.stderr).toContain("`cheap` block");
		expect(learn.stderr).toContain("tsuzuki init --provider claude");
		expect(learn.stderr).not.toContain("ANTHROPIC_API_KEY");
	});

	test("claude writes the default blocks; an unknown provider is a usage error", async () => {
		const { root, novel, cleanup } = await makeFixtures("ko");
		cleanups.push(cleanup);
		expect((await tsuzuki(["init", novel, "--lang", "ko", "--provider", "claude"])).code).toBe(0);
		const config = JSON.parse(readFileSync(join(novel, "tsuzuki.json"), "utf8"));
		const { translate, cheap, fallback } = DEFAULT_CONFIG;
		expect({ translate: config.translate, cheap: config.cheap, fallback: config.fallback }).toEqual(
			{
				translate,
				cheap,
				fallback,
			},
		);
		const other = join(root, "other");
		const bad = await tsuzuki(["init", other, "--lang", "ko", "--provider", "gemini"]);
		expect(bad.code).toBe(2);
		expect(bad.stderr).toContain("--provider must be claude or openai");
		expect(existsSync(other)).toBe(false);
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

describe("round 5", () => {
	// init and import of the zh test book, with `engines` for the commands.
	async function importedNovel(engines: EngineProvider) {
		const { root, novel, cleanup } = await makeFixtures("zh");
		cleanups.push(cleanup);
		const steps = [
			["init", novel, "--lang", "zh", "--title", "T"],
			["import", "-C", novel, "--raw", join(root, "raw"), "--human", join(root, "human")],
		];
		for (const args of steps) expect((await tsuzuki(args, engines)).code).toBe(0);
		return novel;
	}

	test("Fable 4: align --verify runs like the other paid commands, and a zero budget pauses it before any call", async () => {
		const { fake, engines } = fakeEngines("zh");
		const novel = await importedNovel(engines);
		const configPath = join(novel, "tsuzuki.json");
		const config = JSON.parse(readFileSync(configPath, "utf8"));
		writeFileSync(configPath, JSON.stringify({ ...config, budgetUsd: 0 }));
		const paused = await tsuzuki(["align", "-C", novel, "--verify"], engines);
		expect(paused.code).toBe(0);
		expect(paused.stdout).toContain("align paused");
		expect(fake.calls).toHaveLength(0);

		writeFileSync(configPath, JSON.stringify({ ...config, budgetUsd: null }));
		const checked = await tsuzuki(["align", "-C", novel, "--verify"], engines);
		expect(checked.code).toBe(0);
		expect(checked.stdout).toContain("align finished: 1 done");
		expect(checked.stdout).toContain(`Translation starts at raw chapter ${HUMAN + 1}.`);
		expect(fake.calls.length).toBeGreaterThan(0);
	});

	test("an older Tsuzuki's novel: status and a dry run say how to upgrade it and exit 1; export upgrades it", async () => {
		const { fake, engines } = fakeEngines("zh");
		const novel = await importedNovel(engines);
		const database = join(novel, "tsuzuki.db");
		const versionNow = () => {
			const db = new Database(database, { readonly: true });
			const row = db
				.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'")
				.get();
			db.close();
			return row?.value;
		};
		// Schema 5 is what the Tsuzuki before managed files wrote.
		const db = new Database(database);
		db.run("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
		db.close();
		for (const args of [
			["status", "-C", novel],
			["status", "-C", novel, "--json"],
			["translate", "-C", novel, "--dry-run"],
		]) {
			const result = await tsuzuki(args, engines);
			expect(result.code).toBe(1);
			expect(result.stderr.trim()).toBe(NEEDS_UPGRADE);
			expect(result.stderr).toContain('Run "tsuzuki export" in its folder');
		}
		expect(versionNow()).toBe("5");
		expect(fake.calls).toHaveLength(0);
		// Export takes the lock, which upgrades the database even with nothing to build yet.
		await tsuzuki(["export", "-C", novel], engines);
		expect(versionNow()).not.toBe("5");
		expect((await tsuzuki(["status", "-C", novel], engines)).code).toBe(0);
	});

	test("Fable 3: learn with a new holdout says how many translated chapters it sets aside", async () => {
		const { engines } = fakeEngines("zh");
		const novel = await novelWithLearned();
		expect((await tsuzuki(["translate", "-C", novel], engines)).code).toBe(0);
		const same = await tsuzuki(["learn", "-C", novel, "--holdout", `${HOLDOUT}`], engines);
		expect(same.stderr).not.toContain("sets aside");
		const moved = await tsuzuki(["learn", "-C", novel, "--holdout", `${HOLDOUT + 1}`], engines);
		expect(moved.code).toBe(0);
		expect(moved.stderr).toMatch(
			/The new holdout sets aside 3 translated chapters; translating them again costs up to \$[\d.]+\./,
		);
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

		// The dry run counts the blocked chapter apart from those it sends, and names the budget.
		const dry = await tsuzuki(
			["translate", "-C", novel, "--dry-run", "--budget", "7"],
			again.engines,
		);
		expect(dry.stdout).toContain("Dry run: 2 chapters to translate, sent to");
		expect(dry.stdout).toContain(
			"1 chapter is recorded as blocked at no cost: the content check blocks it, so nothing is sent.",
		);
		expect(dry.stdout).toContain("Budget: $7.00 on this novel's total spend");
		const uncapped = await tsuzuki(["translate", "-C", novel, "--dry-run"], again.engines);
		expect(uncapped.stdout).toContain("Budget: none, so this run can spend without a cap.");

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

describe("clearance generation (ADR 0001)", () => {
	const pause =
		"translate paused: raw chapter 12 was flagged for sexual content involving minors. What was learned and noted before that is out of date and is not sent. Run `tsuzuki learn`, then `tsuzuki prepass`, then run this command again.";

	test("a minors refusal mid-run pauses; the rebuild is free; nothing of the chapter is sent after it", async () => {
		// Chapter 12 has its own paragraph, summary and term, so anything derived from it is visible.
		const marker = "白雪";
		const isTranslate12 = (request: EngineRequest) =>
			request.purpose === "translate" && request.body.includes("## Chapter to translate\n\n第12章");
		const { fake, engines } = fakeEngines("zh", (request) => {
			if (request.json === NOTES_SCHEMA && request.body.startsWith("Chapter 12:")) {
				const own = {
					source: marker,
					rendering: "Snow Marker",
					type: "character",
					gender: "female",
				};
				return {
					kind: "ok",
					text: JSON.stringify({
						summary: "SUMMARY-12: a girl stands in the snow.",
						terms: [...BOOKS.zh.terms, { ...own, aliases: [] }],
						contentFlags: { sexualContent: "none", minorsInSexualContent: false },
					}),
				};
			}
			return isTranslate12(request)
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request);
		});
		const { novel, cleanup } = await prepareNovel("zh", engines, (root) =>
			appendFileSync(join(root, "raw", "12.txt"), `\n\n${marker}站在雪地里，一句话也没有说。`),
		);
		cleanups.push(cleanup);

		const first = await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], engines);
		expect(first.code).toBe(0);
		expect(first.stdout.split(pause)).toHaveLength(2);
		const refusedAt = fake.calls.findIndex(isTranslate12);
		expect(refusedAt).toBeGreaterThan(0);
		const status = await tsuzuki(["status", "-C", novel]);
		expect(status.stdout).toContain(
			"Learned data: out of date (raw chapter 12 was flagged for sexual content involving minors). Run tsuzuki learn, then tsuzuki prepass.",
		);

		const calls = fake.calls.length;
		expect(
			(await tsuzuki(["learn", "-C", novel, "--holdout", String(HOLDOUT)], engines)).code,
		).toBe(0);
		expect((await tsuzuki(["prepass", "-C", novel], engines)).code).toBe(0);
		expect(fake.calls).toHaveLength(calls);
		expect((await tsuzuki(["status", "-C", novel])).stdout).toContain("Learned data: current");

		const resumed = await tsuzuki(["translate", "-C", novel], engines);
		expect(resumed.code).toBe(0);
		expect(resumed.stdout).toContain("translate finished");
		expect((await statusJson(novel)).chapters.translate.pending).toBe(0);
		expect(fake.calls.length).toBeGreaterThan(calls);

		const text = (request: EngineRequest) => `${request.prefix}\n${request.body}`;
		const holding = fake.calls.filter((c) => text(c).includes(`${marker}站在雪地里`));
		expect(holding.map((c) => c.purpose)).toEqual(["prepass", "translate"]);
		for (const call of fake.calls.slice(refusedAt + 1)) {
			expect(text(call)).not.toContain(marker);
			expect(text(call)).not.toContain("SUMMARY-12");
			expect(text(call)).not.toContain("Snow Marker");
		}
	});

	test("a minors refusal on the last translate job still ends the run paused", async () => {
		const novel = await novelWithLearned();
		const { engines } = fakeEngines("zh", (request) =>
			request.purpose === "translate" && request.body.includes("## Chapter to translate\n\n第13章")
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request),
		);
		const run = await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], engines);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain(
			"translate paused: raw chapter 13 was flagged for sexual content involving minors. What was learned",
		);
		expect(run.stdout).not.toContain("translate finished");
	});

	test("eval --judge with a minors refusal on the last holdout job pauses and sends no judge request", async () => {
		const novel = await novelWithLearned();
		const { fake, engines } = fakeEngines("zh", (request) =>
			request.purpose === "eval" && request.body.includes("## Chapter to translate\n\n第10章")
				? { kind: "refusal", category: "sexual content involving minors" }
				: reply("zh", request),
		);
		const run = await tsuzuki(["eval", "-C", novel, "--judge", "--concurrency", "1"], engines);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("eval paused: raw chapter 10 was flagged");
		expect(fake.calls.some((c) => c.purpose === "eval-judge")).toBe(false);
		const evalDir = join(novel, "eval");
		const reports = existsSync(evalDir)
			? readdirSync(evalDir).filter((f) => f.startsWith("report"))
			: [];
		expect(reports).toEqual([]);
	});

	test("A32: a bare learn after a pause keeps the split an earlier --holdout chose", async () => {
		const novel = await novelWithLearned();
		const split = () => {
			const db = new Database(join(novel, "tsuzuki.db"), { readonly: true });
			try {
				const read = (key: string) =>
					db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)
						?.value;
				return { from: read("holdout_raw_from"), generation: read("clearance_generation") };
			} finally {
				db.close();
			}
		};
		const before = split();
		const { engines } = fakeEngines("zh");
		// The instruction a clearance pause prints.
		expect((await tsuzuki(["learn", "-C", novel], engines)).code).toBe(0);
		expect(split()).toEqual(before);
		const config: { holdout: number } = JSON.parse(
			readFileSync(join(novel, "tsuzuki.json"), "utf8"),
		);
		expect(config.holdout).toBe(HOLDOUT);
	});

	test("a prepass whose last re-asked chapter comes back flagged pauses and leaves the glossary alone", async () => {
		const novel = await novelWithLearned();
		// A manual entry changes the content check's prompt, so a rebuild asks every chapter again.
		const glossaryPath = join(novel, "learned", "glossary.json");
		const glossary: { entries: Record<string, unknown>[] } = JSON.parse(
			readFileSync(glossaryPath, "utf8"),
		);
		const manual = {
			...glossary.entries[0],
			source: "师父",
			rendering: "Master",
			origin: "manual",
		};
		writeFileSync(
			glossaryPath,
			JSON.stringify({ ...glossary, entries: [...glossary.entries, manual] }),
		);
		const { engines } = fakeEngines("zh");
		expect((await tsuzuki(["learn", "-C", novel, "--holdout", "3"], engines)).code).toBe(0);
		const before = readFileSync(glossaryPath, "utf8");

		const flagging = fakeEngines("zh", (request) =>
			request.json === NOTES_SCHEMA && request.body.startsWith("Chapter 13:")
				? {
						kind: "ok",
						text: JSON.stringify({
							summary: "",
							terms: [],
							contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
						}),
					}
				: reply("zh", request),
		);
		const run = await tsuzuki(["prepass", "-C", novel], flagging.engines);
		expect(run.code).toBe(0);
		expect(flagging.fake.calls.at(-1)?.body.startsWith("Chapter 13:")).toBe(true);
		expect(run.stdout).toContain("prepass paused: raw chapter 13 was flagged");
		expect(run.stdout).not.toContain("prepass finished");
		expect(readFileSync(glossaryPath, "utf8")).toBe(before);
	});

	test("a schema 2 folder fails translate before any call, and runs after learn and prepass", async () => {
		const novel = await novelWithLearned();
		downgradeToSchema2(novel);
		const { fake, engines } = fakeEngines("zh");
		const stale = await tsuzuki(["translate", "-C", novel], engines);
		expect(stale.code).toBe(1);
		expect(stale.stderr).toContain(
			'What was learned is out of date: this novel folder was last used by an older Tsuzuki. Run "tsuzuki learn", then "tsuzuki prepass".',
		);
		expect(fake.calls).toHaveLength(0);

		expect(
			(await tsuzuki(["learn", "-C", novel, "--holdout", String(HOLDOUT)], engines)).code,
		).toBe(0);
		expect((await tsuzuki(["prepass", "-C", novel], engines)).code).toBe(0);
		// Schema 2's leftover stays: no record proves Tsuzuki wrote it, and nothing reads it.
		expect(existsSync(join(novel, "learned", "style-basis.json"))).toBe(true);
		const run = await tsuzuki(["translate", "-C", novel], engines);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("translate finished: 3 done");
	});
});

// Rewrites a schema 3 novel folder the way schema 2 left it: notes with a basis and no
// stamps, translations without one, no clearance keys, terms cached by group, and the
// basis fields and style-basis.json in learned/.
function downgradeToSchema2(novel: string) {
	const db = new Database(join(novel, "tsuzuki.db"));
	try {
		db.run("ALTER TABLE chapter_notes DROP COLUMN generation");
		db.run("ALTER TABLE chapter_notes DROP COLUMN prompt_hash");
		db.run("ALTER TABLE chapter_notes ADD COLUMN basis_json TEXT");
		db.run(
			`UPDATE chapter_notes SET basis_json = '[{"from":' || raw_idx || ',"to":' || raw_idx || '}]'`,
		);
		db.run("ALTER TABLE translations DROP COLUMN generation");
		db.run(
			"DELETE FROM meta WHERE key IN ('clearance_generation', 'clearance_reason', 'learned_generation')",
		);
		db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('learn:terms:1', '[]')");
		db.run("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
	} finally {
		db.close();
	}
	const glossaryPath = join(novel, "learned", "glossary.json");
	const glossary: { entries: Record<string, unknown>[] } = JSON.parse(
		readFileSync(glossaryPath, "utf8"),
	);
	const withBasis = glossary.entries.map((entry) => ({ ...entry, basis: [{ from: 1, to: 8 }] }));
	writeFileSync(glossaryPath, JSON.stringify({ ...glossary, entries: withBasis }, null, "\t"));
	writeFileSync(join(novel, "learned", "style-basis.json"), '[{"from":1,"to":8}]');
}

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
