// The live run panel (DESIGN section 9): the CLI's status block with buttons
// for its keys. It shows on every page of a novel while something runs there,
// and as an end card after a run until the owner dismisses it.

import { type ReactNode, useEffect, useState } from "react";
import type { RunSnapshot } from "../../../src/core/run.ts";
import { controlRun } from "../api/runs.ts";
import type { Activity, RunEnd, TaskCommand } from "../shared/events.ts";
import {
	BUDGET_HINT,
	cacheText,
	commandName,
	countsText,
	END_LABELS,
	endText,
	feedLabel,
	jobText,
	modelText,
	parseBudget,
	pauseText,
	problemText,
	progressOf,
	savedOf,
	stateText,
	stopConfirmText,
	taskText,
	usd,
} from "../shared/words.ts";
import { pageWords } from "../shared/words-pipeline.ts";
import { Badge, type BadgeTone } from "./badge.tsx";
import { Button } from "./button.tsx";
import { Dialog } from "./dialog.tsx";
import { INPUT_CLASS } from "./field.tsx";
import { type FeedItem, useNovelEvents } from "./novel-events.tsx";

type RunActivity = Extract<Activity, { kind: "run" }>;
type ControlData = Parameters<typeof controlRun>[0]["data"];
type ControlInput = ControlData["control"];

/** How many feed lines the panel shows. */
const FEED_SHOWN = 8;

const STATE_TONES: Record<RunSnapshot["state"]["kind"], BadgeTone> = {
	idle: "neutral",
	running: "accent",
	draining: "warn",
	paused: "warn",
	stopping: "danger",
	stopped: "neutral",
	finished: "good",
};

// Sends button presses for the run or task `target` (what this panel shows) to the
// server, keeping the sentence of a refusal for the panel.
function useControl(novel: string, target: ControlData["target"]) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const send = async (...controls: ControlInput[]) => {
		setBusy(true);
		setError(null);
		try {
			for (const control of controls) await controlRun({ data: { novel, target, control } });
		} catch (failure) {
			setError(problemText(failure));
		} finally {
			setBusy(false);
		}
	};
	return { send, error, busy, setError };
}

/**
 * The panel for novel `novel`: the live run, a task line, or the last run's
 * end card. Renders nothing when the novel is idle and the end was dismissed.
 */
export function RunPanel({ novel }: { novel: string }) {
	const { activity, last, feed, dismissLast } = useNovelEvents();
	// Keyed by run: a Stop confirmation, an error or a busy flag never carries over to the next run (U33).
	if (activity?.kind === "run") {
		return <LiveRun key={activity.runId} novel={novel} run={activity} feed={feed} />;
	}
	if (activity?.kind === "task") {
		return <TaskLine novel={novel} command={activity.command} startedAt={activity.startedAt} />;
	}
	// A task that went well shows its result on its own page.
	if (last && last.outcome !== "done") return <EndCard end={last} onDismiss={dismissLast} />;
	return null;
}

// The ribbon's colour for each badge tone.
const RIBBONS: Record<BadgeTone, string> = {
	neutral: "bg-indigo",
	accent: "bg-indigo",
	good: "bg-moss",
	warn: "bg-ochre",
	declined: "bg-plum",
	danger: "bg-brick",
};

function PanelFrame({
	title,
	state,
	children,
	label,
}: {
	title: string;
	state?: { text: string; tone: BadgeTone };
	children: ReactNode;
	label: string;
}) {
	return (
		<section
			aria-label={label}
			className="relative overflow-hidden rounded-lg border border-rule bg-surface py-5 pr-5 pl-7"
		>
			{/* The ribbon: a bookmark down the panel's edge, the colour of the run's state. */}
			<span
				aria-hidden
				className={`absolute inset-y-0 left-0 w-1.5 ${RIBBONS[state?.tone ?? "accent"]}`}
			/>
			<header className="mb-3 flex flex-wrap items-center justify-between gap-3">
				<h2 className="font-serif text-ink text-xl">{title}</h2>
				{state && <Badge tone={state.tone}>{state.text}</Badge>}
			</header>
			{children}
		</section>
	);
}

function LiveRun({ novel, run, feed }: { novel: string; run: RunActivity; feed: FeedItem[] }) {
	const { snapshot, command, hasEstimate } = run;
	const { state } = snapshot;
	const control = useControl(novel, { kind: "run", runId: run.runId });
	const [confirmStop, setConfirmStop] = useState(false);
	const share = snapshot.total > 0 ? savedOf(snapshot) / snapshot.total : 0;
	const money = (value: number) => usd(value, hasEstimate);
	const paused = state.kind === "paused" ? state.reason : null;
	// The run stays `running` while learn's or eval's paid finishing calls go, so Stop shows until they settle.
	const live = state.kind !== "stopping" && state.kind !== "stopped" && state.kind !== "finished";

	// Null when nothing paid is in progress (no job in flight, no finishing call); then Stop goes at once.
	const stopQuestion = stopConfirmText(snapshot, command);
	const stop = () => {
		if (stopQuestion !== null) setConfirmStop(true);
		else void control.send({ action: "stop" });
	};

	return (
		<PanelFrame
			label="Run in progress"
			title={commandName(command)}
			state={{ text: stateText(snapshot, command), tone: STATE_TONES[state.kind] }}
		>
			<div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
				<p className="font-serif text-2xl text-ink">
					<span className="tabular">{progressOf(snapshot, command)}</span>
				</p>
				<p className="tabular text-muted text-sm">{Math.floor(share * 100)}% done</p>
			</div>
			<div
				role="progressbar"
				aria-label="Progress"
				aria-valuemin={0}
				aria-valuemax={snapshot.total}
				aria-valuenow={savedOf(snapshot)}
				className="mt-2 h-1.5 overflow-hidden rounded-full bg-sunk"
			>
				<div
					className="h-full rounded-full bg-indigo motion-safe:transition-[width] motion-safe:duration-500"
					style={{ width: `${share * 100}%` }}
				/>
			</div>

			<dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
				<Fact label="Spent">
					{money(snapshot.spentUsd)}
					{snapshot.budgetUsd !== null && (
						<span className="text-muted"> of {usd(snapshot.budgetUsd, false)}</span>
					)}
				</Fact>
				<Fact label="Per chapter">
					{snapshot.avgCostUsd === null ? "–" : money(snapshot.avgCostUsd)}
				</Fact>
				<Fact label="Expected total">{money(snapshot.projectedUsd)}</Fact>
				<Fact label="From cache">{cacheText(run.cacheShare)}</Fact>
			</dl>
			<p className="mt-3 text-muted text-sm">{modelText(run.choice)}</p>
			<p className="tabular mt-1 text-ink-soft text-sm">{countsText(snapshot)}</p>

			{paused && (
				<p className="mt-4 rounded-md bg-ochre-soft px-4 py-3 text-ink text-sm leading-relaxed">
					{pauseText(paused, command, hasEstimate)}
				</p>
			)}

			{live && (
				<div className="mt-4 flex flex-wrap items-end gap-x-8 gap-y-4 border-rule border-t pt-4">
					<div className="flex gap-2">
						{state.kind === "running" || state.kind === "idle" ? (
							<Button
								disabled={control.busy}
								onClick={() => void control.send({ action: "pause" })}
							>
								Pause
							</Button>
						) : paused?.kind !== "budget" ? (
							<Button
								variant="primary"
								disabled={control.busy}
								onClick={() => void control.send({ action: "resume" })}
							>
								{paused?.kind === "failures" ? "Try again" : "Resume"}
							</Button>
						) : null}
						<Button variant="danger" disabled={control.busy} onClick={stop}>
							Stop
						</Button>
					</div>
					<BudgetControl
						key={snapshot.budgetUsd ?? "none"}
						budgetUsd={snapshot.budgetUsd}
						resume={paused?.kind === "budget"}
						busy={control.busy}
						onInvalid={control.setError}
						onSet={(budgetUsd, resume) =>
							void control.send(
								{ action: "budget", budgetUsd },
								...(resume ? [{ action: "resume" } as const] : []),
							)
						}
					/>
					<ConcurrencyControl
						value={snapshot.concurrency}
						busy={control.busy}
						onChange={(concurrency) => void control.send({ action: "concurrency", concurrency })}
					/>
				</div>
			)}
			{control.error && (
				<p role="alert" className="mt-3 text-brick text-sm">
					{control.error}
				</p>
			)}

			<Feed items={feed.filter((item) => item.kind === "notice" || item.runId === run.runId)} />

			<Dialog
				open={confirmStop}
				onClose={() => setConfirmStop(false)}
				title="Stop this run?"
				actions={
					<>
						<Button onClick={() => setConfirmStop(false)}>Keep going</Button>
						<Button
							variant="danger"
							onClick={() => {
								setConfirmStop(false);
								void control.send({ action: "stop" });
							}}
						>
							Stop now
						</Button>
					</>
				}
			>
				<p>{stopQuestion}</p>
			</Dialog>
		</PanelFrame>
	);
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div>
			<dt className="text-muted text-xs">{label}</dt>
			<dd className="tabular mt-0.5 text-ink">{children}</dd>
		</div>
	);
}

function BudgetControl({
	budgetUsd,
	resume,
	busy,
	onSet,
	onInvalid,
}: {
	budgetUsd: number | null;
	/** True when the run paused on its budget: the button also resumes. */
	resume: boolean;
	busy: boolean;
	onSet: (budgetUsd: number | null, resume: boolean) => void;
	/** Gets the sentence for text that is not an amount. */
	onInvalid: (message: string) => void;
}) {
	const [text, setText] = useState(budgetUsd === null ? "" : String(budgetUsd));
	const submit = () => {
		const parsed = parseBudget(text);
		if ("error" in parsed) onInvalid(parsed.error);
		else onSet(parsed.budgetUsd, resume);
	};
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<label className="mb-1 block text-muted text-xs" htmlFor="run-budget">
				Budget in dollars
			</label>
			<div className="flex gap-2">
				<input
					id="run-budget"
					inputMode="decimal"
					className={`${INPUT_CLASS} tabular w-28`}
					value={text}
					onChange={(event) => setText(event.target.value)}
					placeholder="no cap"
					aria-describedby="run-budget-note"
				/>
				<Button type="submit" variant={resume ? "primary" : "secondary"} disabled={busy}>
					{resume ? "Set and resume" : "Set"}
				</Button>
			</div>
			<p id="run-budget-note" className="sr-only">
				{BUDGET_HINT}
			</p>
		</form>
	);
}

function ConcurrencyControl({
	value,
	busy,
	onChange,
}: {
	value: number;
	busy: boolean;
	onChange: (value: number) => void;
}) {
	return (
		<fieldset>
			<legend className="mb-1 block text-muted text-xs">Chapters at once</legend>
			<div className="flex items-center gap-1">
				<Button
					variant="quiet"
					aria-label="Fewer at once"
					disabled={busy || value <= 1}
					onClick={() => onChange(value - 1)}
				>
					−
				</Button>
				<span className="tabular w-8 text-center text-ink">{value}</span>
				<Button
					variant="quiet"
					aria-label="More at once"
					disabled={busy || value >= 64}
					onClick={() => onChange(value + 1)}
				>
					+
				</Button>
			</div>
		</fieldset>
	);
}

function Feed({ items }: { items: FeedItem[] }) {
	if (items.length === 0) return null;
	return (
		<div className="mt-4 border-rule border-t pt-3">
			<h3 className="mb-1.5 text-muted text-xs">Latest</h3>
			<ul aria-label="Latest" className="space-y-1 text-sm">
				{items.slice(0, FEED_SHOWN).map((item) =>
					item.kind === "job" ? (
						<li key={item.id} className="flex gap-3">
							<span className="tabular w-28 shrink-0 text-ink-soft">
								{feedLabel(item.label, item.rawIndex)}
							</span>
							<span className={item.result.kind === "failed" ? "text-brick" : "text-ink"}>
								{jobText(item.result)}
							</span>
						</li>
					) : (
						<li key={item.id} className={item.level === "warn" ? "text-ochre" : "text-ink-soft"}>
							{pageWords(item.text)}
						</li>
					),
				)}
			</ul>
		</div>
	);
}

function TaskLine({
	novel,
	command,
	startedAt,
}: {
	novel: string;
	command: TaskCommand;
	startedAt: number;
}) {
	const control = useControl(novel, { kind: "task", startedAt });
	// Only the paid pair check of align can be stopped; the other tasks are short.
	const stoppable = command === "align";
	return (
		<PanelFrame
			label="Run in progress"
			title={commandName(command)}
			state={{ text: "Working", tone: "accent" }}
		>
			<div className="flex items-center justify-between gap-4">
				<p className="text-ink-soft text-sm">{taskText(command)}</p>
				{stoppable && (
					<Button
						variant="danger"
						disabled={control.busy}
						onClick={() => void control.send({ action: "stop" })}
					>
						Stop
					</Button>
				)}
			</div>
			{control.error && <p className="mt-2 text-brick text-sm">{control.error}</p>}
		</PanelFrame>
	);
}

function EndCard({ end, onDismiss }: { end: RunEnd; onDismiss: () => void }) {
	const failures = end.outcome === "done" ? [] : end.failures;
	const lines =
		end.outcome === "finished" || end.outcome === "stopped" || end.outcome === "paused"
			? end.lines
			: [];
	const tone: BadgeTone =
		end.outcome === "finished"
			? "good"
			: end.outcome === "error"
				? "danger"
				: end.outcome === "paused"
					? "warn"
					: "neutral";
	const [now, setNow] = useState<number | null>(null);
	useEffect(() => setNow(Date.now()), []);
	return (
		<PanelFrame
			label="Last run"
			title={`${commandName(end.command)}${end.runId === null ? "" : ` run ${end.runId}`}`}
			state={{ text: END_LABELS[end.outcome], tone }}
		>
			<p className="text-ink leading-relaxed">{pageWords(endText(end))}</p>
			{lines.length > 0 && (
				<ul className="mt-3 space-y-1 text-ink-soft text-sm">
					{lines.map((line) => (
						<li key={line}>{pageWords(line)}</li>
					))}
				</ul>
			)}
			{failures.length > 0 && (
				<div className="mt-3">
					<h3 className="text-muted text-xs">Failed</h3>
					<ul className="mt-1 space-y-1 text-sm">
						{failures.map((failure) => (
							<li key={failure.label}>
								<span className="text-ink-soft">{failure.label}:</span>{" "}
								<span className="text-brick">{pageWords(failure.message)}</span>
							</li>
						))}
					</ul>
				</div>
			)}
			<div className="mt-4 flex items-center justify-between gap-4">
				<span className="text-muted text-xs">
					{now !== null &&
						new Date(end.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
				</span>
				<Button variant="quiet" onClick={onDismiss}>
					Dismiss
				</Button>
			</div>
		</PanelFrame>
	);
}
