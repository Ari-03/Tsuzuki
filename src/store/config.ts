// Validation of tsuzuki.json. Hand-written so error messages name the exact field.

import { isModelId, providerOf } from "../core/pricing.ts";
import type { EngineId, ModelChoice, NovelConfig } from "../core/types.ts";

const ENGINES = ["claude-api", "openai-api", "claude-plan"] as const satisfies readonly EngineId[];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const LANGS = ["zh", "ko", "ja"] as const;

// Which provider's models each engine can run.
const ENGINE_PROVIDER = {
	"claude-api": "anthropic",
	"claude-plan": "anthropic",
	"openai-api": "openai",
} as const satisfies Record<EngineId, string>;

function fail(field: string, problem: string): never {
	throw new Error(`Invalid tsuzuki.json: ${field} ${problem}`);
}

function fields(value: unknown, field: string): Map<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		fail(field, "must be an object");
	}
	return new Map<string, unknown>(Object.entries(value));
}

function text(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "") fail(field, "must be a non-empty string");
	return value;
}

function number(value: unknown, field: string, opts: { min: number; integer?: boolean }): number {
	if (typeof value !== "number" || !Number.isFinite(value)) fail(field, "must be a number");
	if (opts.integer && !Number.isInteger(value)) fail(field, "must be a whole number");
	if (value < opts.min) fail(field, `must be at least ${opts.min}`);
	return value;
}

function bool(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") fail(field, "must be true or false");
	return value;
}

function oneOf<const T extends readonly string[]>(
	value: unknown,
	field: string,
	options: T,
): T[number] {
	const found = options.find((option) => option === value);
	if (found === undefined) fail(field, `must be one of ${options.join(", ")}`);
	return found;
}

function modelChoice(value: unknown, field: string): ModelChoice {
	const o = fields(value, field);
	const engine = oneOf(o.get("engine"), `${field}.engine`, ENGINES);
	const model = text(o.get("model"), `${field}.model`);
	if (!isModelId(model)) fail(`${field}.model`, `"${model}" is not a model in the price table`);
	if (providerOf(model) !== ENGINE_PROVIDER[engine]) {
		fail(`${field}.model`, `"${model}" cannot run on engine ${engine}`);
	}
	return {
		engine,
		model,
		effort: oneOf(o.get("effort"), `${field}.effort`, EFFORTS),
		thinking: oneOf(o.get("thinking"), `${field}.thinking`, ["adaptive", "off"]),
	};
}

function band(value: unknown, field: string) {
	const o = fields(value, field);
	const min = number(o.get("min"), `${field}.min`, { min: 0 });
	const max = number(o.get("max"), `${field}.max`, { min: 0 });
	if (min > max) fail(field, "has min greater than max");
	return { min, max };
}

/**
 * Validates a parsed tsuzuki.json and returns a fresh NovelConfig. Throws naming the bad field.
 * `export` came later, so a file without it reads as the default.
 */
export function parseConfig(value: unknown): NovelConfig {
	const o = fields(value, "config");
	const book = fields(o.get("book"), "book");
	const author = book.get("author");
	const fallback = o.get("fallback");
	const budget = o.get("budgetUsd");
	const context = fields(o.get("context"), "context");
	const qc = fields(o.get("qc"), "qc");
	const exported = o.has("export") ? fields(o.get("export"), "export") : null;
	return {
		book: {
			title: text(book.get("title"), "book.title"),
			author: author === null ? null : text(author, "book.author"),
			sourceLang: oneOf(book.get("sourceLang"), "book.sourceLang", LANGS),
		},
		translate: modelChoice(o.get("translate"), "translate"),
		cheap: modelChoice(o.get("cheap"), "cheap"),
		fallback: fallback === null ? null : modelChoice(fallback, "fallback"),
		budgetUsd: budget === null ? null : number(budget, "budgetUsd", { min: 0 }),
		concurrency: number(o.get("concurrency"), "concurrency", { min: 1, integer: true }),
		holdout: number(o.get("holdout"), "holdout", { min: 0, integer: true }),
		cacheTtl: oneOf(o.get("cacheTtl"), "cacheTtl", ["short", "long"]),
		maxOutputTokens: number(o.get("maxOutputTokens"), "maxOutputTokens", {
			min: 1,
			integer: true,
		}),
		context: {
			summaries: number(context.get("summaries"), "context.summaries", { min: 0, integer: true }),
			tailChars: number(context.get("tailChars"), "context.tailChars", { min: 0, integer: true }),
			coreGlossarySize: number(context.get("coreGlossarySize"), "context.coreGlossarySize", {
				min: 0,
				integer: true,
			}),
		},
		qc: {
			paragraphRatio: band(qc.get("paragraphRatio"), "qc.paragraphRatio"),
			lengthRatioBand: band(qc.get("lengthRatioBand"), "qc.lengthRatioBand"),
		},
		export: {
			withHuman: exported ? bool(exported.get("withHuman"), "export.withHuman") : false,
		},
	};
}
