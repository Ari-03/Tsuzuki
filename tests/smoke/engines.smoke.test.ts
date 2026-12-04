// Real-API smoke test for both engines. It costs a fraction of a cent per run
// and is skipped unless asked for:
//
//   TSUZUKI_SMOKE=1 bun test tests/smoke
//
// The Claude case also needs Anthropic credentials: ANTHROPIC_API_KEY, or an
// `ant auth login` profile (ANTHROPIC_PROFILE, or a profile file under the
// SDK's config folder). The OpenAI case needs OPENAI_API_KEY. Each case is
// skipped on its own when its credentials are missing.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ModelChoice } from "../../src/core/types.ts";
import { parseJsonReply, requestFor } from "../../src/engines/call.ts";
import type { Engine } from "../../src/engines/engine.ts";
import { createEngine } from "../../src/engines/factory.ts";

const env = process.env;
const smoke = env.TSUZUKI_SMOKE === "1";

// Mirrors the SDK's config folder lookup on macOS and Linux.
function hasAntProfile(): boolean {
	if (env.ANTHROPIC_PROFILE) return true;
	const root =
		env.ANTHROPIC_CONFIG_DIR ??
		(env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "anthropic") : null) ??
		(env.HOME ? join(env.HOME, ".config", "anthropic") : null);
	const configs = root ? join(root, "configs") : null;
	return configs !== null && existsSync(configs) && readdirSync(configs).length > 0;
}

const hasClaude = smoke && (Boolean(env.ANTHROPIC_API_KEY) || hasAntProfile());
const hasOpenAi = smoke && Boolean(env.OPENAI_API_KEY);

const SNIPPET = "李明推开了沉重的木门。院子里一片寂静，只有风吹过竹林的声音。";
const PREFIX =
	"Translate the Chinese text the user sends into natural English. Output only the translation.";
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SCHEMA = {
	type: "object",
	properties: { english: { type: "string" } },
	required: ["english"],
	additionalProperties: false,
};

const hasEnglish = (value: unknown): value is { english: string } =>
	typeof value === "object" &&
	value !== null &&
	"english" in value &&
	typeof value.english === "string";

function engineFor(choice: ModelChoice): Engine {
	const availability = createEngine(choice.engine);
	if (availability.kind !== "ready") throw new Error(availability.reason);
	return availability.engine;
}

// Translates the snippet as plain text, then asks for the same as JSON.
async function smokeTest(choice: ModelChoice) {
	const engine = engineFor(choice);
	const parts = {
		purpose: "translate",
		prefix: PREFIX,
		maxOutputTokens: 2_000,
		cacheTtl: "short",
	} as const;

	const plain = await engine.complete(
		requestFor(choice, { ...parts, body: SNIPPET, json: null }),
		AbortSignal.timeout(60_000),
	);
	expect(plain.kind).toBe("ok");
	if (plain.kind !== "ok") return;
	expect(plain.text.trim()).not.toBe("");
	expect(plain.text).not.toMatch(CJK);
	expect(plain.usage.output).toBeGreaterThan(0);
	expect(plain.costUsd).toBeGreaterThan(0);
	expect(plain.costUsd).toBeLessThan(0.01);

	const json = await engine.complete(
		requestFor(choice, {
			...parts,
			body: `Reply as JSON with the translation in "english".\n\n${SNIPPET}`,
			json: SCHEMA,
		}),
		AbortSignal.timeout(60_000),
	);
	const reply = parseJsonReply(json, hasEnglish);
	expect(reply.english).not.toMatch(CJK);
	expect(reply.english.trim()).not.toBe("");
}

describe("engine smoke (real APIs)", () => {
	test.skipIf(!hasClaude)(
		"claude-api translates with claude-haiku-5-5",
		() =>
			smokeTest({
				engine: "claude-api",
				model: "claude-haiku-5-5",
				effort: "low",
				thinking: "off",
			}),
		120_000,
	);

	test.skipIf(!hasOpenAi)(
		"openai-api translates with gpt-6-luna",
		() =>
			smokeTest({ engine: "openai-api", model: "gpt-6-luna", effort: "low", thinking: "adaptive" }),
		120_000,
	);
});
