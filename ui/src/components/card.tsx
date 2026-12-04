// A bordered surface that groups one thing: a novel, a form, a run.

import type { HTMLAttributes, ReactNode } from "react";

/** A surface with an optional heading. Extra props go to the `<section>`. */
export function Card({
	title,
	aside,
	children,
	className = "",
	...props
}: Omit<HTMLAttributes<HTMLElement>, "title"> & {
	title?: ReactNode;
	/** Shown at the right of the heading: a state, a total. */
	aside?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className={`rounded-lg border border-rule bg-surface p-5 ${className}`} {...props}>
			{(title || aside) && (
				<header className="mb-3 flex items-baseline justify-between gap-4">
					{title && <h2 className="font-serif text-ink text-lg">{title}</h2>}
					{aside}
				</header>
			)}
			{children}
		</section>
	);
}
