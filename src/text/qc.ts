import type { GlossaryMatch, NovelConfig, QcFinding } from "../core/types.ts";
import { cjkSamples, containsCjk, paragraphs, stripRuby } from "./cjk.ts";

const REFUSAL =
	/\bI (?:can['’]t|cannot|won['’]t|am not able to)\b|\bI['’]m unable to\b|\bcannot (?:assist|help|translate)\b/i;
const REFUSAL_SCAN_CHARS = 300;
const REFUSAL_MAX_SHARE = 0.15;
const EXCERPT_MAX_CHARS = 200;
const CJK_SAMPLES = 5;

/**
 * Returns an excerpt when the output looks like a refusal written as text:
 * under 15% of the expected length, with a refusal phrase in its first 300
 * characters. Null otherwise.
 */
export function looksLikeRefusal(output: string, expectedChars: number): string | null {
	const trimmed = output.trim();
	if (trimmed.length >= expectedChars * REFUSAL_MAX_SHARE) return null;
	const head = trimmed.slice(0, REFUSAL_SCAN_CHARS);
	const match = REFUSAL.exec(head);
	if (!match) return null;
	const rest = trimmed.slice(match.index);
	const lineEnd = rest.indexOf("\n");
	return (lineEnd === -1 ? rest : rest.slice(0, lineEnd)).slice(0, EXCERPT_MAX_CHARS).trim();
}

/** Everything `runQc` needs about one translated chapter. */
export type QcInput = {
	source: string;
	output: string;
	matched: GlossaryMatch[];
	/** Learned English chars per source char. */
	lengthRatio: number;
	/** The engine result was cut off at the output limit. */
	truncated: boolean;
	qc: NovelConfig["qc"];
};

/**
 * Deterministic checks from ARCHITECTURE section 10. An empty output or a
 * text refusal is not a translation, so the content checks are skipped for it.
 */
export function runQc(input: QcInput): QcFinding[] {
	const { output, qc, lengthRatio } = input;
	const findings: QcFinding[] = input.truncated ? [{ severity: "flag", check: "truncated" }] : [];
	if (output.trim().length === 0) return [{ severity: "flag", check: "empty" }, ...findings];

	const source = stripRuby(input.source);
	const body = withoutTitle(output);
	const sourceChars = charCount(source);
	const excerpt = looksLikeRefusal(output, sourceChars * lengthRatio);
	if (excerpt !== null) return [...findings, { severity: "flag", check: "refusal-text", excerpt }];

	if (containsCjk(output)) {
		findings.push({
			severity: "flag",
			check: "leftover-cjk",
			samples: cjkSamples(output, CJK_SAMPLES),
		});
	}

	for (const { entry } of input.matched) {
		const renderings = [entry.rendering, ...entry.acceptedRenderings];
		if (renderings.some((r) => hasWord(output, r))) continue;
		findings.push({
			severity: entry.status === "locked" ? "flag" : "warn",
			check: "glossary-missing",
			source: entry.source,
			expected: entry.rendering,
		});
	}

	const sourceParagraphs = paragraphs(source).length;
	if (sourceParagraphs > 0) {
		const ratio = paragraphs(body).length / sourceParagraphs;
		const { min, max } = qc.paragraphRatio;
		if (ratio < min || ratio > max) {
			findings.push({ severity: "flag", check: "paragraph-ratio", ratio, min, max });
		}
	}

	if (sourceChars > 0 && lengthRatio > 0) {
		const ratio = charCount(body) / sourceChars;
		const min = lengthRatio * qc.lengthRatioBand.min;
		const max = lengthRatio * qc.lengthRatioBand.max;
		if (ratio < min || ratio > max) {
			findings.push({ severity: "flag", check: "length-ratio", ratio, min, max });
		}
	}

	return findings;
}

// The output's leading `# Title` line, which has no counterpart in the source text.
function withoutTitle(output: string): string {
	return output.replace(/^\s*#[^\n]*(?:\n|$)/, "");
}

// Code points of the trimmed text.
function charCount(text: string): number {
	return [...text.trim()].length;
}

// Case-insensitive whole-word search; an empty rendering never matches.
function hasWord(text: string, word: string): boolean {
	const trimmed = word.trim();
	if (trimmed.length === 0) return false;
	const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}
