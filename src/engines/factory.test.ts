import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineId, ZERO_USAGE } from "../core/types.ts";
import {
	isNotesReply,
	isStyleReply,
	isTermsReply,
	NOTES_SCHEMA,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
} from "../knowledge/index.ts";
import { type Engine, EngineError, type JsonSchema } from "./engine.ts";
import {
	createEngine,
	FAKE_ENGINE_WARNING,
	FAKE_TEXT,
	hasAntProfile,
	withRetries,
} from "./factory.ts";

// A temp folder for one test, removed afterwards.
function withTempDir(run: (dir: string) => void | Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), "tsuzuki-factory-"));
		try {
			await run(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

describe("createEngine", () => {
	test("openai-api is unavailable without OPENAI_API_KEY", () => {
		expect(createEngine("openai-api", {})).toEqual({
			kind: "unavailable",
			id: "openai-api",
			reason: "OPENAI_API_KEY is not set",
		});
		expect(createEngine("openai-api", { OPENAI_API_KEY: "" }).kind).toBe("unavailable");
	});

	test("openai-api is ready with OPENAI_API_KEY", () => {
		const availability = createEngine("openai-api", { OPENAI_API_KEY: "sk-test" });
		expect(availability.kind).toBe("ready");
		if (availability.kind === "ready") expect(availability.engine.id).toBe("openai-api");
	});

	test("claude-plan is unavailable in v1", () => {
		expect(createEngine("claude-plan", {})).toEqual({
			kind: "unavailable",
			id: "claude-plan",
			reason: "not implemented in v1",
		});
	});

	test(
		"claude-api is unavailable with no key and an empty config folder",
		withTempDir((dir) => {
			expect(createEngine("claude-api", { ANTHROPIC_CONFIG_DIR: dir })).toEqual({
				kind: "unavailable",
				id: "claude-api",
				reason: "no ANTHROPIC_API_KEY and no ant auth login profile",
			});
		}),
	);

	test(
		"claude-api is ready with ANTHROPIC_API_KEY or an ant auth login profile",
		withTempDir((dir) => {
			const withKey = createEngine("claude-api", {
				ANTHROPIC_CONFIG_DIR: dir,
				ANTHROPIC_API_KEY: "sk-ant-test",
			});
			expect(withKey.kind).toBe("ready");
			if (withKey.kind === "ready") expect(withKey.engine.id).toBe("claude-api");

			expect(hasAntProfile({ ANTHROPIC_CONFIG_DIR: dir })).toBe(false);
			mkdirSync(join(dir, "configs"));
			writeFileSync(join(dir, "configs", "default.json"), "{}");
			expect(hasAntProfile({ ANTHROPIC_CONFIG_DIR: dir })).toBe(true);
			expect(createEngine("claude-api", { ANTHROPIC_CONFIG_DIR: dir }).kind).toBe("ready");
		}),
	);
});

describe("TSUZUKI_ENGINE=fake", () => {
	const request = (json: JsonSchema | null) =>
		({
			purpose: "prepass",
			model: "claude-haiku-5-5",
			effort: "low",
			thinking: "off",
			prefix: "",
			body: "王明推开了门。",
			json,
			maxOutputTokens: 100,
			cacheTtl: "short",
		}) as const;

	// The only in-process fake-mode test, because the warning is once per process.
	test("serves a $0 fake for every id, answers each schema, and warns once", async () => {
		const warnings: string[] = [];
		const warn = (text: string) => {
			warnings.push(text);
		};
		const signal = new AbortController().signal;
		const ids: EngineId[] = ["claude-api", "openai-api", "claude-plan"];
		for (const id of ids) {
			const availability = createEngine(id, { TSUZUKI_ENGINE: "fake" }, warn);
			if (availability.kind !== "ready") throw new Error(availability.reason);
			expect(availability.engine.id).toBe(id);
			const text = await availability.engine.complete(request(null), signal);
			expect(text).toMatchObject({ kind: "ok", text: FAKE_TEXT, costUsd: 0 });
		}
		const availability = createEngine("claude-api", { TSUZUKI_ENGINE: "fake" }, warn);
		if (availability.kind !== "ready") throw new Error(availability.reason);
		const guards = [
			[NOTES_SCHEMA, isNotesReply],
			[TERMS_SCHEMA, isTermsReply],
			[STYLE_SCHEMA, isStyleReply],
		] as const;
		for (const [schema, guard] of guards) {
			const result = await availability.engine.complete(request(schema), signal);
			expect(result.costUsd).toBe(0);
			if (result.kind !== "ok") throw new Error(result.kind);
			expect(guard(JSON.parse(result.text))).toBe(true);
		}
		expect(warnings).toEqual([FAKE_ENGINE_WARNING]);
	});

	test(
		"the real CLI runs every model step with no keys and warns once per command",
		withTempDir(async (dir) => {
			mkdirSync(join(dir, "raw"));
			mkdirSync(join(dir, "human"));
			for (let n = 1; n <= 4; n++) {
				writeFileSync(join(dir, "raw", `${n}.txt`), `第${n}章\n\n王明独自走进青云宗的大门。`);
				if (n <= 3) {
					writeFileSync(join(dir, "human", `${n}.txt`), `Chapter ${n}\n\nWang Ming walked in.`);
				}
			}
			const novel = join(dir, "novel");
			const main = join(import.meta.dir, "..", "cli", "main.ts");
			const env = { PATH: process.env.PATH, HOME: dir, TSUZUKI_ENGINE: "fake" };
			const steps = [
				["init", novel, "--lang", "zh", "--title", "Fake"],
				["import", "-C", novel, "--raw", join(dir, "raw"), "--human", join(dir, "human")],
				["align", "-C", novel],
				["learn", "-C", novel, "--holdout", "1"],
				["prepass", "-C", novel],
				["translate", "-C", novel],
				["eval", "-C", novel, "--judge"],
				["status", "-C", novel],
			];
			let report = "";
			for (const args of steps) {
				const run = Bun.spawnSync([process.execPath, main, ...args], { env });
				const stderr = run.stderr.toString();
				expect({ args, code: run.exitCode, stderr }).toMatchObject({ code: 0 });
				const usesEngines = !["init", "import", "align"].includes(args[0] ?? "");
				expect(stderr.split(FAKE_ENGINE_WARNING).length - 1).toBe(usesEngines ? 1 : 0);
				report ||= /Report: (\S+)/.exec(run.stdout.toString())?.[1] ?? "";
			}
			// The judge's fake scores are valid (1-5), so the holdout chapter is scored.
			expect(readFileSync(report, "utf8")).toMatch(/\| 1 \/ 1 \/ 1 \|/);
			const chapter = readFileSync(join(novel, "out", "chapters", "0004.md"), "utf8");
			expect(chapter).toContain(FAKE_TEXT);
		}),
		30_000,
	);
});

describe("retries", () => {
	// A purpose withRetries retries; translate and eval calls are retried by their worker.
	const request = {
		purpose: "learn",
		model: "gpt-6.2-sol",
		effort: "low",
		thinking: "adaptive",
		prefix: "",
		body: "hi",
		json: null,
		maxOutputTokens: 100,
		cacheTtl: "short",
	} as const;

	test("a 429 insufficient_quota surfaces after one request", async () => {
		const original = globalThis.fetch;
		let requests = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requests++;
				return Response.json(
					{ error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" } },
					{ status: 429 },
				);
			},
			{ preconnect: original.preconnect },
		);
		try {
			const availability = createEngine("openai-api", { OPENAI_API_KEY: "sk-test" });
			if (availability.kind !== "ready") throw new Error(availability.reason);
			const error = await availability.engine
				.complete(request, new AbortController().signal)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(EngineError);
			if (error instanceof EngineError) expect(error.kind).toBe("credit-exhausted");
			expect(requests).toBe(1);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("transient failures are retried, then the answer comes back", async () => {
		let calls = 0;
		const engine: Engine = {
			id: "openai-api",
			async complete() {
				calls++;
				if (calls < 3) throw new EngineError("overloaded", "busy", { engine: "openai-api" });
				return {
					kind: "ok",
					text: "ok",
					engine: "openai-api",
					model: "gpt-6.2-sol",
					usage: ZERO_USAGE,
					costUsd: 0,
					costIsEstimate: false,
				};
			},
		};
		const result = await withRetries(engine, 0).complete(request, new AbortController().signal);
		expect(result.kind).toBe("ok");
		expect(calls).toBe(3);
	});

	test("translate and eval calls pass through unretried, for their worker to rebuild", async () => {
		let calls = 0;
		const engine: Engine = {
			id: "openai-api",
			async complete() {
				calls++;
				throw new EngineError("rate-limited", "slow down", { engine: "openai-api" });
			},
		};
		for (const purpose of ["translate", "eval"] as const) {
			const error = await withRetries(engine, 0)
				.complete({ ...request, purpose }, new AbortController().signal)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(EngineError);
		}
		expect(calls).toBe(2);
	});
});
