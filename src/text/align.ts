import type { AlignmentGroup, ChapterInfo } from "../core/types.ts";

// Steps as [raw chapters, human chapters]. Index 0 must stay 1:1.
const STEPS = [
	[1, 1],
	[1, 2],
	[2, 1],
	[1, 3],
	[3, 1],
	[1, 0],
	[0, 1],
] as const;
const NON_ONE_PENALTY = 0.5;
const SKIP_PENALTY = 0.8;
const NUMBER_BONUS = 0.4;
const MARGIN_SCALE = 0.25;

type Book = {
	raw: ChapterInfo[];
	human: ChapterInfo[];
	/** Prefix sums of charCount, so a group's size is two lookups. */
	rawSum: number[];
	humanSum: number[];
	rawNum: (number | null)[];
	humanNum: (number | null)[];
};

type StepCost = { total: number; fit: number };

/**
 * Aligns raw and human chapters with a dynamic program over 1:1, 1:2, 2:1,
 * 1:3, 3:1 and skip steps (ARCHITECTURE section 4). A step costs the log
 * deviation of its length ratio from the book's median ratio, plus a penalty
 * for non-1:1 steps (larger for skips), minus a bonus when chapter numbers in
 * the titles agree. Trailing raw chapters past the human side are left out.
 */
export function alignChapters(raw: ChapterInfo[], human: ChapterInfo[]): AlignmentGroup[] {
	const book = prepare(raw, human);
	const estimate = median(human.map((c) => c.charCount)) / median(raw.map((c) => c.charCount));
	const first = solve(book, Number.isFinite(estimate) && estimate > 0 ? estimate : 1);
	// Refine the ratio from the 1:1 groups of a first pass, then align again.
	const oneToOne = first.filter((g) => g.raw === 1 && g.human === 1).map((g) => g.ratio);
	const groups = oneToOne.length > 0 ? solve(book, median(oneToOne)) : first;
	return groups.map((g) => ({
		raw: range(book.raw, g.rawStart, g.raw),
		human: range(book.human, g.humanStart, g.human),
		confidence: g.confidence,
		method: "auto",
	}));
}

function prepare(raw: ChapterInfo[], human: ChapterInfo[]): Book {
	const byIndex = (a: ChapterInfo, b: ChapterInfo) => a.index - b.index;
	const r = [...raw].sort(byIndex);
	const h = [...human].sort(byIndex);
	return {
		raw: r,
		human: h,
		rawSum: prefixSums(r),
		humanSum: prefixSums(h),
		rawNum: r.map((c) => chapterNumber(c.title)),
		humanNum: h.map((c) => chapterNumber(c.title)),
	};
}

// Runs the DP for one median ratio and returns the chosen groups in reading order.
function solve(book: Book, medianRatio: number) {
	const n = book.raw.length;
	const m = book.human.length;
	const width = m + 1;
	const best = new Float64Array((n + 1) * width).fill(Number.POSITIVE_INFINITY);
	const choice = new Int8Array((n + 1) * width).fill(-1);
	best[0] = 0;

	// Cost of arriving at (i, j) by step s, or null when the step does not fit.
	const arrive = (i: number, j: number, s: number) => {
		const step = STEPS[s];
		if (!step) return null;
		const [a, b] = step;
		if (i < a || j < b) return null;
		const before = best[(i - a) * width + (j - b)] ?? Number.POSITIVE_INFINITY;
		if (before === Number.POSITIVE_INFINITY) return null;
		const cost = stepCost(book, medianRatio, i - a, a, j - b, b);
		return { cost, total: before + cost.total };
	};

	for (let i = 0; i <= n; i++) {
		for (let j = 0; j <= m; j++) {
			if (i === 0 && j === 0) continue;
			for (let s = 0; s < STEPS.length; s++) {
				const option = arrive(i, j, s);
				if (option && option.total < (best[i * width + j] ?? Number.POSITIVE_INFINITY)) {
					best[i * width + j] = option.total;
					choice[i * width + j] = s;
				}
			}
		}
	}

	// All human chapters must be placed; trailing raw chapters are free.
	let i = 0;
	for (let k = 1; k <= n; k++) {
		if ((best[k * width + m] ?? 0) < (best[i * width + m] ?? 0)) i = k;
	}
	let j = m;
	const groups: {
		rawStart: number;
		raw: number;
		humanStart: number;
		human: number;
		ratio: number;
		confidence: number;
	}[] = [];
	while (i > 0 || j > 0) {
		const s = choice[i * width + j] ?? -1;
		const chosen = arrive(i, j, s);
		const step = STEPS[s];
		if (!chosen || !step) break;
		let alternative = Number.POSITIVE_INFINITY;
		for (let t = 0; t < STEPS.length; t++) {
			const other = t === s ? null : arrive(i, j, t);
			if (other) alternative = Math.min(alternative, other.total);
		}
		const margin = alternative - chosen.total;
		const confidence = Math.exp(-chosen.cost.fit) * (1 - Math.exp(-margin / MARGIN_SCALE));
		const [a, b] = step;
		groups.push({
			rawStart: i - a,
			raw: a,
			humanStart: j - b,
			human: b,
			ratio: groupRatio(book, i - a, a, j - b, b),
			confidence: Math.round(confidence * 1000) / 1000,
		});
		i -= a;
		j -= b;
	}
	return groups.reverse();
}

// Cost of grouping raw[r, r+a) with human[h, h+b). `fit` leaves out the number bonus.
function stepCost(
	book: Book,
	medianRatio: number,
	r: number,
	a: number,
	h: number,
	b: number,
): StepCost {
	if (a === 0 || b === 0) return { total: SKIP_PENALTY, fit: SKIP_PENALTY };
	const deviation = Math.abs(Math.log(groupRatio(book, r, a, h, b) / medianRatio));
	const fit = deviation + (a === 1 && b === 1 ? 0 : NON_ONE_PENALTY);
	const agree = numbersAgree(book.rawNum.slice(r, r + a), book.humanNum.slice(h, h + b));
	return { total: fit - (agree ? NUMBER_BONUS : 0), fit };
}

// Human chars per raw char for a group; 0-length chapters count as 1 char.
function groupRatio(book: Book, r: number, a: number, h: number, b: number): number {
	const rawChars = (book.rawSum[r + a] ?? 0) - (book.rawSum[r] ?? 0);
	const humanChars = (book.humanSum[h + b] ?? 0) - (book.humanSum[h] ?? 0);
	return Math.max(1, humanChars) / Math.max(1, rawChars);
}

// Every chapter in the group has a number, and the first numbers on both sides are equal.
function numbersAgree(raw: (number | null)[], human: (number | null)[]): boolean {
	if (raw.length === 0 || human.length === 0) return false;
	if (raw.includes(null) || human.includes(null)) return false;
	return raw[0] === human[0];
}

function range(chapters: ChapterInfo[], start: number, count: number) {
	const from = chapters[start];
	const to = chapters[start + count - 1];
	return count > 0 && from && to ? { from: from.index, to: to.index } : null;
}

function prefixSums(chapters: ChapterInfo[]): number[] {
	const sums = [0];
	for (const c of chapters) sums.push((sums.at(-1) ?? 0) + c.charCount);
	return sums;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const hi = sorted[mid];
	const lo = sorted[sorted.length % 2 === 0 ? mid - 1 : mid];
	return hi === undefined || lo === undefined ? Number.NaN : (hi + lo) / 2;
}

const CJK_DIGITS: Record<string, number> = {
	〇: 0,
	零: 0,
	一: 1,
	二: 2,
	两: 2,
	兩: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
};
const CJK_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10_000, 萬: 10_000 };

/** The chapter number in a title: the first Arabic number, else a CJK numeral after 第. */
export function chapterNumber(title: string): number | null {
	const normalized = title.normalize("NFKC");
	const digits = /\d+/.exec(normalized);
	if (digits) return Number.parseInt(digits[0], 10);
	const cjk = /第([〇零一二两兩三四五六七八九十百千万萬]+)/u.exec(normalized)?.[1];
	return cjk ? parseCjkNumeral(cjk) : null;
}

// 一百一十二 -> 112, 十五 -> 15, 一〇五 -> 105 (positional when there are no units).
function parseCjkNumeral(text: string): number {
	const chars = [...text];
	if (!chars.some((c) => c in CJK_UNITS)) {
		return chars.reduce((total, c) => total * 10 + (CJK_DIGITS[c] ?? 0), 0);
	}
	let total = 0;
	let section = 0;
	let digit = 0;
	for (const c of chars) {
		const unit = CJK_UNITS[c];
		if (unit === undefined) {
			digit = CJK_DIGITS[c] ?? 0;
		} else if (unit === 10_000) {
			total += (section + digit) * unit;
			section = 0;
			digit = 0;
		} else {
			section += (digit || 1) * unit;
			digit = 0;
		}
	}
	return total + section + digit;
}
