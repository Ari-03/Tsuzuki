// Which raw chapters translate and eval work on, read from the alignment and meta.

import type { Store } from "../core/store.ts";
import type { AlignmentGroup } from "../core/types.ts";

/** Meta key `learn` writes: the first raw index of the holdout. */
export const HOLDOUT_META_KEY = "holdout_raw_from";

/**
 * First raw chapter after the human translation: one past the highest raw
 * index in or before the last aligned group that has a human side. 1 when
 * nothing is aligned.
 */
export function translateStart(alignment: AlignmentGroup[]): number {
	const lastHuman = alignment.findLastIndex((g) => g.human !== null);
	const rawEnds = alignment.slice(0, lastHuman + 1).flatMap((g) => (g.raw ? [g.raw.to] : []));
	return Math.max(0, ...rawEnds) + 1;
}

/**
 * Raw chapters of the holdout: every raw index in a group with both sides
 * that starts at or after `meta.holdout_raw_from`. Throws when learn has not
 * recorded the holdout.
 */
export function holdoutRawIndexes(store: Store): number[] {
	const from = Number(store.getMeta(HOLDOUT_META_KEY) ?? Number.NaN);
	if (!Number.isInteger(from)) {
		throw new Error(`No holdout recorded (meta ${HOLDOUT_META_KEY}). Run "tsuzuki learn" first.`);
	}
	return store
		.getAlignment()
		.flatMap(({ raw, human }) =>
			raw && human && raw.from >= from ? rangeOf(raw.from, raw.to) : [],
		);
}

/** The aligned group that contains a raw chapter, when it has a human side. */
export function humanGroupOf(alignment: AlignmentGroup[], rawIndex: number) {
	return alignment.find((g) => g.raw && g.human && g.raw.from <= rawIndex && rawIndex <= g.raw.to)
		?.human;
}

/** Inclusive integer range; empty when `to < from`. */
export function rangeOf(from: number, to: number): number[] {
	return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}
