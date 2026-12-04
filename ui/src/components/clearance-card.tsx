// The clearance card (DESIGN section 10): what made Tsuzuki set aside what it
// had learned, and the three ordinary starts that continue the translation.
// Its state comes from the store through the pipeline view, so it is the same
// after a reload or a server restart. Its buttons follow the pipeline's own
// prerequisites (`clearanceSteps`), so after a changed reimport it points to
// the Alignment page before Learn. It also says how many translated chapters
// are set aside until translate runs again.

import { getRouteApi, Link } from "@tanstack/react-router";
import { type ClearanceStepState, clearanceSteps } from "../shared/pipeline-rules.ts";
import { staleText } from "../shared/words.ts";
import {
	CLEARANCE_STEPS,
	CLEARANCE_WAITING,
	clearancePageFirst,
	clearanceTitle,
	type Pipeline,
	type StartCommand,
	setAsideText,
	startProblemText,
	waitingText,
} from "../shared/words-pipeline.ts";
import { Button } from "./button.tsx";

const layout = getRouteApi("/n/$novel");

// The pages a clearance step can wait for: the steps done on a page, not with a start dialog.
const PAGES = { import: "/n/$novel/import", align: "/n/$novel/align" } as const;

// The earlier page a held-back step must be finished on first, with the link's words.
function pageFirst(state: ClearanceStepState) {
	if (state.kind !== "blocked" || !("missing" in state.block)) return null;
	const { missing } = state.block;
	if (missing !== "import" && missing !== "align") return null;
	return { step: missing, ...clearancePageFirst(missing) };
}

// The line under a step: what it does, why it waits, or that it is done.
function noteOf(state: ClearanceStepState, about: string, busy: string | null): string {
	switch (state.kind) {
		case "done":
			return "Done.";
		case "ready":
			return busy ?? about;
		case "waiting":
			return CLEARANCE_WAITING;
		case "blocked": {
			const { block } = state;
			if (!("missing" in block)) return startProblemText(block.engineProblem);
			const page = pageFirst(state);
			return page ? page.about : waitingText(block.missing);
		}
	}
}

/**
 * The card while `pipeline.clearance` is open. A step's button shows once the
 * step before it is done and the pipeline would let it start; each opens the
 * ordinary start dialog for its run. A step held back by an earlier page
 * (import or align) links to that page instead.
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
	const { novel } = layout.useParams();
	const { cause, detail } = staleText(clearance.reason);
	const states = clearanceSteps(pipeline);
	const setAside = setAsideText(pipeline.numbers.translate.setAside);

	return (
		<section
			aria-label="Clearance"
			className="rounded-lg border border-ochre/45 bg-surface p-6 shadow-[inset_0_3px_0_var(--ochre)]"
		>
			<h2 className="font-serif text-2xl text-ink">{clearanceTitle(clearance.translationBegun)}</h2>
			<p className="mt-3 max-w-prose text-ink leading-relaxed">{cause}</p>
			<p className="mt-2 max-w-prose text-ink-soft leading-relaxed">{detail}</p>
			{setAside && <p className="mt-2 max-w-prose text-ink-soft leading-relaxed">{setAside}</p>}

			<ol className="mt-5 grid gap-3 sm:grid-cols-3">
				{CLEARANCE_STEPS.map((step, i) => {
					const state: ClearanceStepState = states[i] ?? { kind: "waiting" };
					const isDone = state.kind === "done";
					const ready = state.kind === "ready";
					const page = pageFirst(state);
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
								) : page ? (
									<Link
										to={PAGES[page.step]}
										params={{ novel }}
										className="inline-flex items-center justify-center rounded-md border border-indigo bg-indigo px-3.5 py-1.5 font-medium text-on-indigo text-sm transition-colors hover:opacity-90"
									>
										{page.label}
									</Link>
								) : (
									<span className={isDone ? "text-ink-soft" : "text-muted"}>{step.label}</span>
								)}
							</div>
							<p className={`text-sm ${isDone ? "text-moss" : "text-ink-soft"}`}>
								{noteOf(state, step.about, busy)}
							</p>
						</li>
					);
				})}
			</ol>
		</section>
	);
}
