// A short state word in a tinted pill: a chapter's state, a run's state.

import type { ReactNode } from "react";

const TONES = {
	neutral: "bg-sunk text-ink-soft",
	accent: "bg-indigo-soft text-indigo",
	good: "bg-moss-soft text-moss",
	warn: "bg-ochre-soft text-ochre",
	declined: "bg-plum-soft text-plum",
	danger: "bg-brick-soft text-brick",
};

/** The colour of a badge, by meaning. */
export type BadgeTone = keyof typeof TONES;

/** A small label for a state. The words come from the caller; the tone only supports them. */
export function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
	return (
		<span
			className={`inline-flex items-center rounded-full px-2 py-0.5 font-medium text-xs leading-5 ${TONES[tone]}`}
		>
			{children}
		</span>
	);
}
