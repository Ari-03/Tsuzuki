// The pipeline (DESIGN section 9): the seven steps as one thread, each with
// what it has produced, the one step to do next, and the buttons that open a
// page or a start dialog. A start button waits, and says why, while an earlier
// step is missing or the novel is busy. The last run sits under the steps.

import { useRouter } from "@tanstack/react-router";
import type { MouseEvent, ReactNode } from "react";
import type { RunEnd } from "../shared/events.ts";
import {
	ALL_DONE,
	lastRunText,
	type Pipeline,
	type PipelineStepId,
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

// The steps a start needs done first. Eval never blocks translate.
const REQUIRES: Record<StartCommand, PipelineStepId[]> = {
	learn: ["import", "align"],
	prepass: ["align", "learn"],
	eval: ["learn"],
	translate: ["learn"],
};

const STATE_TONES: Record<PipelineStepState, BadgeTone> = {
	done: "good",
	next: "accent",
	waiting: "neutral",
	stale: "warn",
	optional: "neutral",
};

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
	const base = `/n/${encodeURIComponent(novel)}`;
	const stateOf = (id: PipelineStepId) => pipeline.steps.find((s) => s.id === id)?.state;
	const { numbers } = pipeline;

	// Why `command` cannot start yet, or null when it can.
	const blockedBy = (command: StartCommand, step: Step): string | null => {
		const missing = REQUIRES[command].find((id) => stateOf(id) !== "done");
		if (missing) return waitingText(missing);
		if (step.engineProblem) return startProblemText(step.engineProblem);
		return busy;
	};

	const start = (command: StartCommand, step: Step, again: boolean) => {
		const reason = blockedBy(command, step);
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
					<PageLink key="import" href={`${base}/import`} primary={pipeline.next === "import"}>
						{step.state === "done" ? "Import again" : "Import"}
					</PageLink>,
				];
			case "align":
				return [
					<PageLink key="align" href={`${base}/align`} primary={pipeline.next === "align"}>
						{step.state === "done" ? "Review" : "Align"}
					</PageLink>,
				];
			case "learn":
				return [start("learn", step, step.state === "done" || step.state === "stale")];
			case "prepass":
				return [start("prepass", step, step.state === "done")];
			case "eval":
				return [
					...(numbers.eval.reports > 0
						? [
								<PageLink key="open" href={`${base}/eval`}>
									Open
								</PageLink>,
							]
						: []),
					start("eval", step, numbers.eval.reports > 0),
				];
			case "translate":
				return [start("translate", step, false)];
			case "export":
				return [
					<PageLink key="export" href={`${base}/export`} primary={pipeline.next === "export"}>
						Export
					</PageLink>,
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
				{pipeline.next === null && <p className="basis-full text-moss">{ALL_DONE}</p>}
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
}: {
	step: Step;
	number: number;
	isNext: boolean;
	isLast: boolean;
	actions: ReactNode[];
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

// A button-shaped link to another page of the novel. Pages arrive package by
// package, so it takes a plain path; a plain click still navigates in place.
function PageLink({
	href,
	primary = false,
	children,
}: {
	href: string;
	primary?: boolean;
	children: ReactNode;
}) {
	const router = useRouter();
	const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		event.preventDefault();
		void router.navigate({ href });
	};
	return (
		<a
			href={href}
			onClick={onClick}
			className={`inline-flex items-center justify-center rounded-md border px-3.5 py-1.5 font-medium text-sm transition-colors ${primary ? "border-indigo bg-indigo text-on-indigo hover:opacity-90" : "border-rule bg-surface text-ink hover:border-ink-soft"}`}
		>
			{children}
		</a>
	);
}
