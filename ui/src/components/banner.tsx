// A full-width notice at the top of a page: the fake engine, a terminal
// command holding the novel, a problem with a provider.

import type { ReactNode } from "react";

const TONES = {
	info: "border-indigo/30 bg-indigo-soft text-ink",
	warn: "border-ochre/40 bg-ochre-soft text-ink",
	danger: "border-brick/40 bg-brick-soft text-ink",
};

/** A notice that stays while its cause lasts. `role="status"` so screen readers hear it. */
export function Banner({
	tone = "info",
	children,
	action,
}: {
	tone?: keyof typeof TONES;
	children: ReactNode;
	/** A button or link at the right. */
	action?: ReactNode;
}) {
	return (
		<div
			role="status"
			className={`flex items-center justify-between gap-4 rounded-md border px-4 py-2.5 text-sm ${TONES[tone]}`}
		>
			<div>{children}</div>
			{action}
		</div>
	);
}
