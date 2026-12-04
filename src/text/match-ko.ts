import { isHangul } from "./cjk.ts";
import type { LangMatcher } from "./glossary.ts";

/** Particles that may follow a Korean name (ARCHITECTURE section 10), longest first. */
export const KOREAN_PARTICLES = [
	"이라고",
	"에게",
	"에서",
	"으로",
	"부터",
	"까지",
	"처럼",
	"보다",
	"한테",
	"께서",
	"이다",
	"라고",
	"이",
	"가",
	"은",
	"는",
	"을",
	"를",
	"의",
	"에",
	"와",
	"과",
	"도",
	"만",
	"로",
	"께",
	"야",
	"아",
	"님",
	"씨",
] as const;

const MIN_STEM = 2;

/** Strips one trailing particle, longest first, unless that leaves fewer than 2 syllables. */
export function stripKoreanParticle(word: string): string {
	const length = [...word].length;
	for (const particle of KOREAN_PARTICLES) {
		if (word.endsWith(particle) && length - particle.length >= MIN_STEM) {
			return word.slice(0, -particle.length);
		}
	}
	return word;
}

/**
 * Korean: a form matches at the start of a word, followed by a non-Hangul
 * character or by a particle and then a non-Hangul character.
 */
export const koMatcher: LangMatcher = {
	minLength: 2,
	prepare: (text) => text,
	accepts: (text, start, end) => {
		if (isHangul(text[start - 1])) return false;
		if (!isHangul(text[end])) return true;
		return KOREAN_PARTICLES.some(
			(particle) => text.startsWith(particle, end) && !isHangul(text[end + particle.length]),
		);
	},
};
