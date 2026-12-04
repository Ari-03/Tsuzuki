// Script-level helpers shared by matching, QC and alignment.

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
// A bracket that directly follows a CJK character: `強敵[とも]`.
const RUBY =
	/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])\[([^[\]\n]*)\]/gu;
const SAMPLE_MAX_CHARS = 20;

/** Splits text on blank lines into trimmed, non-empty paragraphs. */
export function paragraphs(text: string): string[] {
	return text
		.split(/\r?\n[^\S\n]*\r?\n/)
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
}

/** Removes inline ruby readings (`強敵[とも]` becomes `強敵`). Other brackets are kept. */
export function stripRuby(text: string): string {
	return text.replace(RUBY, (whole, reading: string) => (KANA.test(reading) ? "" : whole));
}

/** True when the text has any Han, Hiragana, Katakana or Hangul character. */
export function containsCjk(text: string): boolean {
	return CJK.test(text);
}

/** Up to `max` distinct runs of CJK characters, in order of first appearance. */
export function cjkSamples(text: string, max: number): string[] {
	const samples = new Set<string>();
	for (const [run] of text.matchAll(CJK_RUN)) {
		if (samples.size >= max) break;
		samples.add([...run].slice(0, SAMPLE_MAX_CHARS).join(""));
	}
	return [...samples];
}

/** True when the character is Hangul (syllable or jamo). Used for Korean word boundaries. */
export function isHangul(char: string | undefined): boolean {
	return char !== undefined && /\p{Script=Hangul}/u.test(char);
}

/** True when the character is katakana, counting the prolonged sound mark `ー`. */
export function isKatakana(char: string | undefined): boolean {
	return char !== undefined && /[\p{Script=Katakana}ー]/u.test(char);
}
