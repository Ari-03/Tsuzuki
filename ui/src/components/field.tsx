// A labelled form control with an optional hint and error, so every form reads the same.

import { type ReactNode, useId } from "react";

/** Classes for a text or number input (width is the caller's), shared so inputs outside a Field match. */
export const INPUT_CLASS =
	"rounded-md border border-rule bg-surface px-3 py-1.5 text-ink placeholder:text-muted focus:border-indigo focus:outline-none";

/**
 * A label above a control. `children` gets the id to put on the control, so
 * the label and the hint are tied to it.
 */
export function Field({
	label,
	hint,
	error,
	children,
	className = "",
}: {
	label: ReactNode;
	hint?: ReactNode;
	error?: string | null;
	children: (props: { id: string; "aria-describedby"?: string }) => ReactNode;
	className?: string;
}) {
	const id = useId();
	const noteId = `${id}-note`;
	const note = error ?? hint;
	return (
		<div className={`space-y-1 ${className}`}>
			<label htmlFor={id} className="block font-medium text-ink-soft text-sm">
				{label}
			</label>
			{children({ id, ...(note ? { "aria-describedby": noteId } : {}) })}
			{note && (
				<p id={noteId} className={`text-sm ${error ? "text-brick" : "text-muted"}`}>
					{note}
				</p>
			)}
		</div>
	);
}
