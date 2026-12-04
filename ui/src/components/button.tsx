// The one button of the UI. Variants say how weighty the action is, not what it does.

import type { ButtonHTMLAttributes } from "react";

const VARIANTS = {
	/** The main action of a place: start, save, create. */
	primary: "bg-indigo text-on-indigo border-indigo hover:opacity-90",
	/** An ordinary action next to a primary one. */
	secondary: "bg-surface text-ink border-rule hover:border-ink-soft",
	/** A small action that should not draw the eye: dismiss, minus, plus. */
	quiet: "bg-transparent text-ink-soft border-transparent hover:bg-sunk hover:text-ink",
	/** Ends something that cannot be undone: stop a run. */
	danger: "bg-surface text-brick border-brick/50 hover:bg-brick-soft",
};

/** Which kind of button: see `VARIANTS`. */
export type ButtonVariant = keyof typeof VARIANTS;

/** A native button with the UI's look. `type` defaults to "button", so it never submits by accident. */
export function Button({
	variant = "secondary",
	className = "",
	type = "button",
	...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
	return (
		<button
			type={type}
			className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-3.5 py-1.5 font-medium text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${VARIANTS[variant]} ${className}`}
			{...props}
		/>
	);
}
