const MAX_ORDER = 6;
const BETA = 2;

/**
 * chrF: character n-gram F-score (n = 1..6, beta = 2) with whitespace
 * removed, in 0..1. Precision and recall are averaged over the orders both
 * strings are long enough for, then combined, as sacrebleu does.
 */
export function chrF(candidate: string, reference: string): number {
	const hyp = [...candidate.replace(/\s+/gu, "")];
	const ref = [...reference.replace(/\s+/gu, "")];
	let precision = 0;
	let recall = 0;
	let orders = 0;
	for (let n = 1; n <= MAX_ORDER; n++) {
		const hypGrams = ngrams(hyp, n);
		const refGrams = ngrams(ref, n);
		const hypTotal = hyp.length - n + 1;
		const refTotal = ref.length - n + 1;
		if (hypTotal <= 0 || refTotal <= 0) continue;
		let matches = 0;
		for (const [gram, count] of hypGrams) matches += Math.min(count, refGrams.get(gram) ?? 0);
		precision += matches / hypTotal;
		recall += matches / refTotal;
		orders += 1;
	}
	if (orders === 0) return hyp.join("") === ref.join("") ? 1 : 0;
	precision /= orders;
	recall /= orders;
	if (precision + recall === 0) return 0;
	const b2 = BETA * BETA;
	return ((1 + b2) * precision * recall) / (b2 * precision + recall);
}

// Counts of each n-gram of code points.
function ngrams(chars: string[], n: number): Map<string, number> {
	const counts = new Map<string, number>();
	for (let i = 0; i + n <= chars.length; i++) {
		const gram = chars.slice(i, i + n).join("");
		counts.set(gram, (counts.get(gram) ?? 0) + 1);
	}
	return counts;
}
