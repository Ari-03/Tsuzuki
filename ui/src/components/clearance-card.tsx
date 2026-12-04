// The clearance card (DESIGN section 10): what made Tsuzuki set aside what it
// had learned, and the three ordinary starts that continue the translation.
// Its state comes from the store through the pipeline view, so it is the same
// after a reload or a server restart.

import { staleText } from "../shared/words.ts";
import {
	CLEARANCE_STEPS,
	CLEARANCE_WAITING,
	clearanceTitle,
	type Pipeline,
	type StartCommand,
} from "../shared/words-pipeline.ts";
import { Button } from "./button.tsx";

/**
 * The card while `pipeline.clearance` is open. A step's button shows once the
 * step before it is done; each opens the ordinary start dialog for its run.
 */
export function ClearanceCard({
	clearance,
	pipeline,
	busy,
	onStart,
}: {
	clearance: NonNullable<Pipeline["clearance"]>;
	pipeline: Pipeline;
	/** Why nothing can start right now, or null. */
	busy: string | null;
	onStart: (command: StartCommand) => void;
}) {
	const { cause, detail } = staleText(clearance.reason);
	const stateOf = (id: string) => pipeline.steps.find((step) => step.id === id)?.state;
	const done = [stateOf("learn") === "done", stateOf("prepass") === "done", false];

	return (
		<section
			aria-label="Clearance"
			className="rounded-lg border border-ochre/45 bg-surface p-6 shadow-[inset_0_3px_0_var(--ochre)]"
		>
			<h2 className="font-serif text-2xl text-ink">{clearanceTitle(clearance.translationBegun)}</h2>
			<p className="mt-3 max-w-prose text-ink leading-relaxed">{cause}</p>
			<p className="mt-2 max-w-prose text-ink-soft leading-relaxed">{detail}</p>

			<ol className="mt-5 grid gap-3 sm:grid-cols-3">
				{CLEARANCE_STEPS.map((step, i) => {
					const isDone = done[i] === true;
					const ready = !isDone && done.slice(0, i).every(Boolean);
					return (
						<li
							key={step.command}
							className={`flex flex-col gap-3 rounded-md border p-4 ${ready ? "border-indigo/40 bg-indigo-soft/50" : "border-rule"}`}
						>
							<div className="flex items-center gap-3">
								<span
									aria-hidden
									className={`tabular grid size-7 shrink-0 place-items-center rounded-full text-sm ${isDone ? "bg-moss text-surface" : ready ? "bg-indigo text-on-indigo" : "border border-rule text-muted"}`}
								>
									{isDone ? "✓" : i + 1}
								</span>
								{ready ? (
									<Button
										variant="primary"
										disabled={busy !== null}
										title={busy ?? undefined}
										onClick={() => onStart(step.command)}
									>
										{step.label}
									</Button>
								) : (
									<span className={isDone ? "text-ink-soft" : "text-muted"}>{step.label}</span>
								)}
							</div>
							<p className={`text-sm ${isDone ? "text-moss" : "text-ink-soft"}`}>
								{isDone ? "Done." : ready && busy ? busy : ready ? step.about : CLEARANCE_WAITING}
							</p>
						</li>
					);
				})}
			</ol>
		</section>
	);
}
