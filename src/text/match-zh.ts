import type { LangMatcher } from "./glossary.ts";

/** Chinese: no word boundaries, so only longest-first order and the minimum length apply. */
export const zhMatcher: LangMatcher = {
	minLength: 2,
	prepare: (text) => text,
	accepts: () => true,
};
