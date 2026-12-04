// The pipeline (DESIGN section 9): the seven steps as one thread, each with
// what it has produced, the one step to do next, and the buttons that open a
// page or a start dialog. A start button waits, and says why, while an earlier
// step is missing or the novel is busy. The last run sits under the steps.

import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { RunEnd } from "../shared/events.ts";
import { startBlock } from "../shared/pipeline-rules.ts";
import {
	ALL_DONE,
	ATTENTION_LINKS,
	allDoneAttentionText,
	attentionText,
	lastRunText,
	type Pipeline,
	type PipelineStepState,
	STATE_LABELS,
	STEPS,
	type StartCommand,
	spentText,
	startLabel,
	startProblemText,
	waitingText,
} from "../shared/words-pipeline.ts";
import { Badge, type BadgeTone } from "./badge.tsx";
import { Button } from "./button.tsx";
import { useInBrowser } from "./use-in-browser.ts";

type Step = Pipeline["steps"][number];

const STATE_TONES: Record<PipelineStepState, BadgeTone> = {
	done: "good",
	next: "accent",
	waiting: "neutral",
	stale: "warn",
	optional: "neutral",
};

// A button-shaped link to another page of the novel: the primary one is filled.
const linkClass = (primary = false) =>
	`inline-flex items-center justify-center rounded-md border px-3.5 py-1.5 font-medium text-sm transition-colors ${primary ? "border-indigo bg-indigo text-on-indigo hover:opacity-90" : "border-rule bg-surface text-ink hover:border-ink-soft"}`;

// The marker on the thread for each state.
const MARKERS: Record<PipelineStepState, string> = {
	done: "border-moss bg-moss text-surface",
	next: "border-indigo bg-indigo text-on-indigo",
	stale: "border-ochre bg-ochre-soft text-ochre",
	waiting: "border-rule bg-surface text-muted",
	optional: "border-rule border-dashed bg-surface text-muted",
};

/**
 * The pipeline list for novel `novel`. `busy` is why nothing can start right
 * now (or null); `onStart` opens a start dialog; `end` is the last live end
 * event, for how many chapters a stop cut off.
 */
export function PipelineSteps({
	novel,
	pipeline,
	busy,
	end,
	onStart,
}: {
	novel: string;
	pipeline: Pipeline;
	busy: string | null;
	end: RunEnd | null;
	onStart: (command: StartCommand) => void;
}) {
	const { numbers } = pipeline;
	const params = { novel };
	// Flagged or refused chapters once nothing is left to translate (Fable 5).
	const attention =
		pipeline.steps.find((step) => step.id === "translate")?.state === "done"
			? numbers.translate.needsAttention
			: 0;

	// Why `command` cannot start yet, or null when it can. The clearance card uses the same rules.
	const blockedBy = (command: StartCommand): string | null => {
		const block = startBlock(pipeline, command);
		if (block === null) return busy;
		return "missing" in block ? waitingText(block.missing) : startProblemText(block.engineProblem);
	};

	const start = (command: StartCommand, step: Step, again: boolean) => {
		const reason = blockedBy(command);
		return (
			<StartButton
				key={command}
				label={startLabel(command, again)}
				primary={pipeline.next === step.id}
				reason={reason}
				onClick={() => onStart(command)}
			/>
		);
	};

	const actions = (step: Step): ReactNode[] => {
		switch (step.id) {
			case "import":
				return [
					<Link
						key="import"
						to="/n/$novel/import"
						params={params}
						className={linkClass(pipeline.next === "import")}
					>
						{step.state === "done" ? "Import again" : "Import"}
					</Link>,
				];
			case "align":
				return [
					<Link
						key="align"
						to="/n/$novel/align"
						params={params}
						className={linkClass(pipeline.next === "align")}
					>
						{step.state === "done" ? "Review" : "Align"}
					</Link>,
				];
			case "learn":
				return [start("learn", step, step.state === "done" || step.state === "stale")];
			case "prepass":
				return [start("prepass", step, step.state === "done")];
			case "eval":
				return [
					...(numbers.eval.reports > 0
						? [
								<Link key="open" to="/n/$novel/eval" params={params} className={linkClass()}>
									Open
								</Link>,
							]
						: []),
					start("eval", step, numbers.eval.reports > 0),
				];
			case "translate":
				return [start("translate", step, false)];
			case "export":
				return [
					<Link
						key="export"
						to="/n/$novel/export"
						params={params}
						className={linkClass(pipeline.next === "export")}
					>
						Export
					</Link>,
				];
		}
	};

	// Times are local to the browser: the server's time zone may differ.
	const inBrowser = useInBrowser();
	const last = pipeline.lastRun
		? lastRunText(pipeline.lastRun, {
				end,
				clearance: pipeline.clearance !== null,
				...(!inBrowser && { timeOf: () => null }),
			})
		: null;

	return (
		<section aria-labelledby="pipeline-title" data-hydrated={inBrowser}>
			<header className="mb-5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
				<h2 id="pipeline-title" className="font-serif text-3xl text-ink">
					Pipeline
				</h2>
				<p className="tabular text-ink-soft text-sm">{spentText(pipeline.spend)}</p>
				{pipeline.next === null &&
					(attention > 0 ? (
						<p className="basis-full text-ochre">{allDoneAttentionText(attention)}</p>
					) : (
						<p className="basis-full text-moss">{ALL_DONE}</p>
					))}
			</header>

			<ol className="relative">
				{pipeline.steps.map((step, i) => (
					<StepRow
						key={step.id}
						step={step}
						number={i + 1}
						isNext={pipeline.next === step.id}
						isLast={i === pipeline.steps.length - 1}
						actions={actions(step)}
						note={
							step.id === "translate" && attention > 0 ? (
								<p className="mt-1 flex flex-wrap items-baseline gap-x-3 text-ochre text-sm">
									{attentionText(attention)}
									<Link
										to="/n/$novel/chapters"
										params={params}
										search={{ filter: numbers.translate.flagged > 0 ? "flagged" : "refused" }}
										className="text-indigo underline underline-offset-2"
									>
										{ATTENTION_LINKS[numbers.translate.flagged > 0 ? "flagged" : "refused"]}
									</Link>
								</p>
							) : null
						}
					/>
				))}
			</ol>

			{last && (
				<div className="mt-6 border-rule border-t pt-4 text-sm leading-relaxed">
					<p className="text-ink-soft">{last.text}</p>
					{last.warn && <p className="mt-1 text-ochre">{last.warn}</p>}
				</div>
			)}
		</section>
	);
}

function StepRow({
	step,
	number,
	isNext,
	isLast,
	actions,
	note,
}: {
	step: Step;
	number: number;
	isNext: boolean;
	isLast: boolean;
	actions: ReactNode[];
	/** A line under the summary, or null. */
	note: ReactNode;
}) {
	const { name, about } = STEPS[step.id];
	// The step marked next is the one the owner should do; a stale next stays ochre.
	const state: PipelineStepState = isNext && step.state !== "stale" ? "next" : step.state;
	return (
		<li
			aria-current={isNext ? "step" : undefined}
			aria-label={name}
			className="relative grid grid-cols-[2.25rem_minmax(0,1fr)] gap-x-4 pb-2"
		>
			{/* The thread: a line from this step's marker down to the next one. */}
			{!isLast && (
				<span
					aria-hidden
					className={`absolute top-9 bottom-0 left-[1.0625rem] w-px ${step.state === "done" ? "bg-moss/60" : "bg-rule"}`}
				/>
			)}
			<span
				aria-hidden
				className={`tabular relative z-10 mt-3 grid size-9 place-items-center rounded-full border-2 font-serif text-base ${MARKERS[state]}`}
			>
				{state === "done" ? "✓" : number}
			</span>
			<div
				className={`flex flex-wrap items-start justify-between gap-x-6 gap-y-3 rounded-lg px-4 py-3 ${isNext ? "bg-indigo-soft/60 ring-1 ring-indigo/25" : ""}`}
			>
				<div className="min-w-0 max-w-xl flex-1 basis-72">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<h3 className="font-serif text-ink text-xl">{name}</h3>
						<Badge tone={STATE_TONES[state]}>{STATE_LABELS[state]}</Badge>
					</div>
					<p className="mt-0.5 text-muted text-sm">{about}</p>
					<p className="tabular mt-2 text-ink leading-relaxed">{step.summary}</p>
					{note}
					{step.engineProblem && (
						<p className="mt-2 text-ochre text-sm leading-relaxed">
							{startProblemText(step.engineProblem)}
						</p>
					)}
				</div>
				<div className="flex flex-wrap items-start justify-end gap-2">{actions}</div>
			</div>
		</li>
	);
}

// A start button that, while it cannot start, is disabled and says why underneath.
function StartButton({
	label,
	primary,
	reason,
	onClick,
}: {
	label: string;
	primary: boolean;
	reason: string | null;
	onClick: () => void;
}) {
	return (
		<div className="flex max-w-56 flex-col items-end gap-1 text-right">
			<Button
				variant={primary ? "primary" : "secondary"}
				disabled={reason !== null}
				title={reason ?? undefined}
				onClick={onClick}
			>
				{label}
			</Button>
			{reason && <p className="text-muted text-xs leading-snug">{reason}</p>}
		</div>
	);
}
