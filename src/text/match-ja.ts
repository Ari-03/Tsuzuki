import { isKatakana, stripRuby } from "./cjk.ts";
import type { LangMatcher } from "./glossary.ts";

/**
 * Japanese: matching runs on ruby-stripped text, and a form that starts or
 * ends in katakana must not touch more katakana on that side.
 */
export const jaMatcher: LangMatcher = {
	minLength: 2,
	prepare: stripRuby,
	accepts: (text, start, end) => {
		if (isKatakana(text[start]) && isKatakana(text[start - 1])) return false;
		if (isKatakana(text[end - 1]) && isKatakana(text[end])) return false;
		return true;
	},
};
