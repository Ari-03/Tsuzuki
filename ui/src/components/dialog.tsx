// A modal built on the native <dialog>: focus trapping, Escape and the backdrop come from the browser.

import { type ReactNode, useEffect, useId, useRef } from "react";

/**
 * A modal that is open while `open` is true. Escape or the close button call
 * `onClose`; the caller owns the state. `actions` sit at the bottom right.
 */
export function Dialog({
	open,
	onClose,
	title,
	children,
	actions,
}: {
	open: boolean;
	onClose: () => void;
	title: ReactNode;
	children: ReactNode;
	actions?: ReactNode;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	useEffect(() => {
		const dialog = ref.current;
		if (!dialog) return;
		if (open && !dialog.open) dialog.showModal();
		if (!open && dialog.open) dialog.close();
	}, [open]);

	return (
		<dialog
			ref={ref}
			aria-labelledby={titleId}
			onClose={onClose}
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
			className="m-auto w-[min(34rem,calc(100vw-2rem))] rounded-lg border border-rule bg-surface p-0 text-ink shadow-xl"
		>
			{open && (
				<div className="space-y-4 p-6">
					<header className="flex items-start justify-between gap-4">
						<h2 id={titleId} className="font-serif text-xl">
							{title}
						</h2>
						<button
							type="button"
							onClick={onClose}
							aria-label="Close"
							className="-mr-2 -mt-1 rounded px-2 text-muted text-xl leading-none hover:text-ink"
						>
							×
						</button>
					</header>
					<div className="space-y-3 text-sm leading-relaxed">{children}</div>
					{actions && <footer className="flex justify-end gap-2 pt-2">{actions}</footer>}
				</div>
			)}
		</dialog>
	);
}
