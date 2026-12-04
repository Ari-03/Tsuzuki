// JSON schemas for the structured replies of align, learn and prepass, with
// the hand-written guards that `parseJsonReply` checks them against. Every
// schema is strict: all properties required, no extra properties, object root.

import type { ContentFlags, Gender, Term, TermType } from "../core/types.ts";
import type { JsonSchema } from "../engines/engine.ts";

const TERM_TYPES = [
	"character",
	"place",
	"organization",
	"skill",
	"item",
	"title",
	"other",
] as const satisfies readonly TermType[];
const GENDERS = ["male", "female", "other", "unknown"] as const satisfies readonly Gender[];
const SEXUAL_CONTENT = [
	"none",
	"mild",
	"explicit",
] as const satisfies readonly ContentFlags["sexualContent"][];

const object = (properties: Record<string, JsonSchema>): JsonSchema => ({
	type: "object",
	properties,
	required: Object.keys(properties),
	additionalProperties: false,
});
const string: JsonSchema = { type: "string" };
const array = (items: JsonSchema): JsonSchema => ({ type: "array", items });

const TERM_SCHEMA = object({
	source: string,
	rendering: string,
	type: { type: "string", enum: [...TERM_TYPES] },
	gender: { type: "string", enum: [...GENDERS] },
	aliases: array(string),
});

/** align --verify: do the two excerpts describe the same events? */
export const SAME_SCHEMA = object({ same: { type: "boolean" } });

/** learn, per aligned group: the names and terms with the human translator's renderings. */
export const TERMS_SCHEMA = object({ terms: array(TERM_SCHEMA) });

/** learn: the one-page style guide and 2–3 example passages quoted from the sample chapters. */
export const STYLE_SCHEMA = object({
	styleGuide: string,
	examples: array(object({ rawIndex: { type: "integer" }, source: string, translation: string })),
});

/** learn: one voice sheet per requested character. */
export const VOICES_SCHEMA = object({
	voices: array(object({ source: string, name: string, voice: string })),
});

/** prepass, per raw chapter: summary, terms and content flags. */
export const NOTES_SCHEMA = object({
	summary: string,
	terms: array(TERM_SCHEMA),
	contentFlags: object({
		sexualContent: { type: "string", enum: [...SEXUAL_CONTENT] },
		minorsInSexualContent: { type: "boolean" },
	}),
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArrayOf<T>(value: unknown, item: (v: unknown) => v is T): value is T[] {
	return Array.isArray(value) && value.every(item);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function oneOf<T extends string>(options: readonly T[], value: unknown): value is T {
	return options.some((option) => option === value);
}

/** Checks one Term as a model returned it. */
export function isTerm(value: unknown): value is Term {
	return (
		isRecord(value) &&
		isString(value.source) &&
		isString(value.rendering) &&
		oneOf(TERM_TYPES, value.type) &&
		oneOf(GENDERS, value.gender) &&
		isArrayOf(value.aliases, isString)
	);
}

/** Guard for SAME_SCHEMA. */
export function isSameReply(value: unknown): value is { same: boolean } {
	return isRecord(value) && typeof value.same === "boolean";
}

/** Guard for TERMS_SCHEMA. */
export function isTermsReply(value: unknown): value is { terms: Term[] } {
	return isRecord(value) && isArrayOf(value.terms, isTerm);
}

/** One example as the model proposed it, before the verbatim check. */
export type ExampleReply = { rawIndex: number; source: string; translation: string };

function isExampleReply(value: unknown): value is ExampleReply {
	return (
		isRecord(value) &&
		Number.isInteger(value.rawIndex) &&
		isString(value.source) &&
		isString(value.translation)
	);
}

/** Guard for STYLE_SCHEMA. The style guide must not be blank. */
export function isStyleReply(
	value: unknown,
): value is { styleGuide: string; examples: ExampleReply[] } {
	return (
		isRecord(value) &&
		isString(value.styleGuide) &&
		value.styleGuide.trim().length > 0 &&
		isArrayOf(value.examples, isExampleReply)
	);
}

/** Guard for VOICES_SCHEMA. */
export function isVoicesReply(
	value: unknown,
): value is { voices: { source: string; name: string; voice: string }[] } {
	const isVoice = (v: unknown) =>
		isRecord(v) && isString(v.source) && isString(v.name) && isString(v.voice);
	return isRecord(value) && Array.isArray(value.voices) && value.voices.every(isVoice);
}

// The flags a model reports; `checkRefused` is set by code, never by the model.
type ReplyFlags = Omit<ContentFlags, "checkRefused">;

function isContentFlags(value: unknown): value is ReplyFlags {
	return (
		isRecord(value) &&
		oneOf(SEXUAL_CONTENT, value.sexualContent) &&
		typeof value.minorsInSexualContent === "boolean"
	);
}

/** Guard for NOTES_SCHEMA. */
export function isNotesReply(
	value: unknown,
): value is { summary: string; terms: Term[]; contentFlags: ReplyFlags } {
	return (
		isRecord(value) &&
		isString(value.summary) &&
		isArrayOf(value.terms, isTerm) &&
		isContentFlags(value.contentFlags)
	);
}
