// The confirmations before a paid step starts (DESIGN section 9, "Pipeline"):
// learn and prepass show the budget and the spend so far; prepass names its
// model, and learn plans each model's calls and estimate and asks how many
// pairs to keep back for the eval, saying what a changed number sets aside
// (`planLearnRun`); translate and eval also plan
// the run as the fields or the novel change (no lock, no engine call) and show
// what it will send and cost, and start only once that plan matches the fields
// and the novel as last seen. Start sends the plan's revision as `confirmed`, so
// the server refuses a run whose plan moved since (U28). Starting goes through
// `startRun`, so every safety rule is the server's; a refusal stays in the
// dialog, which stays open and plans again.

import { getRouteApi } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { RunOverrides } from "../../../src/app/index.ts";
import type { Effort, ModelChoice } from "../../../src/core/types.ts";
import type { getSettings } from "../api/novel.ts";
import { planLearnRun, planRun, startRun } from "../api/runs.ts";
import { modelText, parseBudget, routesText } from "../shared/words.ts";
import { judgePlanText } from "../shared/words-eval.ts";
import {
	ABOUT_EVAL,
	aboutRun,
	budgetHint,
	budgetLine,
	DIALOG_TITLES,
	defaultHoldout,
	HOLDOUT_LABEL,
	holdoutChangeText,
	holdoutHint,
	holdoutProblem,
	JUDGE_LABEL,
	KEEP_CAP_TEXT,
	LEARN_PLANNING,
	type LearnPlan,
	LIMIT_PROBLEM,
	learnModelText,
	learnTotalText,
	moneyText,
	NO_BUDGET_TEXT,
	needsPrepassText,
	type Pipeline,
	PROMPT_LABEL,
	planText,
	rangeProblem,
	restampLines,
	retryFlaggedLabel,
	retryRefusedLabel,
	START_BUTTONS,
	type StartCommand,
	startProblemText,
} from "../shared/words-pipeline.ts";
import { Button } from "./button.tsx";
import { Dialog } from "./dialog.tsx";
import { INPUT_CLASS } from "./field.tsx";

const layout = getRouteApi("/n/$novel");

/** The settings page's data; the dialogs read the novel's config and the priced models from it. */
export type Settings = Awaited<ReturnType<typeof getSettings>>;

type Request = Parameters<typeof startRun>[0]["data"]["request"];
/** A translate or eval run as planned: the start request without `confirmed`. */
export type PlanRequest = Parameters<typeof planRun>[0]["data"]["request"];
/** What a translate or eval run would send and cost, as `planRun` answers. */
export type Plan = Awaited<ReturnType<typeof planRun>>;

/** How long the fields must rest before the run is planned again. */
const PLAN_DEBOUNCE_MS = 300;

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly Effort[];

/** What every start dialog gets from the pipeline page. */
type DialogProps = {
	novel: string;
	pipeline: Pipeline;
	settings: Settings;
	/** Why nothing can start right now, or null. */
	busy: string | null;
	onClose: () => void;
};

/**
 * The start dialog for `command`, or nothing when it is null. The page owns
 * which one is open; a started run closes it.
 */
export function StartDialog({ command, ...props }: DialogProps & { command: StartCommand | null }) {
	switch (command) {
		case null:
			return null;
		case "learn":
		case "prepass":
			return <SimpleDialog command={command} {...props} />;
		case "eval":
		case "translate":
			return <PlannedDialog command={command} {...props} />;
	}
}

/**
 * Starts a run and closes the dialog, or keeps the server's sentence for the
 * dialog and calls `onRefused`, where a planned dialog plans again: a start
 * refused because the plan changed (`planChangedText`) then shows the new numbers.
 */
export function useStart(novel: string, onClose: () => void, onRefused?: () => void) {
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const start = async (request: Request) => {
		setPending(true);
		setError(null);
		try {
			await startRun({ data: { novel, request } });
			onClose();
			// The run panel is at the top of the page.
			window.scrollTo({ top: 0 });
		} catch (failure) {
			setError(startProblemText(failure));
			onRefused?.();
		} finally {
			setPending(false);
		}
	};
	return { start, error, pending };
}

/** The start request for a planned run: the request, and the revision of the plan the owner saw. */
export const confirmedRequest = (request: PlanRequest, plan: Plan): Request => ({
	...request,
	confirmed: plan.revision,
});

// The dialog's footer and the sentence that keeps the start button disabled.
function Actions({
	command,
	onClose,
	onStart,
	pending,
	blocked,
}: {
	command: StartCommand;
	onClose: () => void;
	onStart: () => void;
	pending: boolean;
	blocked: boolean;
}) {
	return (
		<>
			<Button onClick={onClose}>Cancel</Button>
			<Button variant="primary" disabled={pending || blocked} onClick={onStart}>
				{pending ? "Starting…" : START_BUTTONS[command]}
			</Button>
		</>
	);
}

// A sentence under the fields: a refusal, a warning or a quiet note.
function Note({ tone, children }: { tone: "error" | "warn" | "quiet"; children: ReactNode }) {
	const tones = {
		error: "text-brick",
		warn: "rounded-md bg-ochre-soft px-3 py-2 text-ink",
		quiet: "text-muted",
	};
	return (
		<p role={tone === "error" ? "alert" : undefined} className={tones[tone]}>
			{children}
		</p>
	);
}

function SimpleDialog({
	command,
	novel,
	pipeline,
	settings,
	busy,
	onClose,
}: DialogProps & { command: "learn" | "prepass" }) {
	const { start, error, pending } = useStart(novel, onClose);
	const { prepass, align } = pipeline.numbers;
	const { config } = settings;
	// Learn refuses a holdout that leaves no pair to learn from, so the field starts below that.
	const [holdoutText, setHoldoutText] = useState(() =>
		String(defaultHoldout(config.holdout, align.pairs)),
	);
	const holdout = wholeNumber(holdoutText);
	const problem = command === "learn" ? holdoutProblem(holdout, align.pairs) : null;
	const plan = useLearnPlan(novel, command === "learn" && problem === null ? holdout : null);
	// Learn starts only once the owner has seen its numbers for the holdout typed.
	const request: Request | null =
		command === "prepass"
			? { command, range: null }
			: holdout !== null && problem === null && plan?.kind === "ready"
				? { command, holdout }
				: null;
	const setAside = plan?.kind === "ready" ? holdoutChangeText(plan.plan) : null;
	return (
		<Dialog
			open
			onClose={onClose}
			title={DIALOG_TITLES[command]}
			actions={
				<Actions
					command={command}
					onClose={onClose}
					onStart={() => request !== null && void start(request)}
					pending={pending}
					blocked={busy !== null || request === null}
				/>
			}
		>
			<p className="text-ink">{aboutRun(command, prepass.total - prepass.ready)}</p>
			{command === "learn" && (
				<div>
					<label htmlFor="learn-holdout" className="mb-1 block text-muted text-xs">
						{HOLDOUT_LABEL}
					</label>
					<NumberInput
						id="learn-holdout"
						value={holdoutText}
						describedBy="learn-holdout-note"
						onChange={setHoldoutText}
					/>
					<p id="learn-holdout-note" className="mt-1 max-w-prose text-muted text-xs">
						{holdoutHint(align.pairs)}
					</p>
				</div>
			)}
			<dl className="grid grid-cols-[7rem_1fr] gap-x-4 gap-y-1.5">
				<dt className="text-muted">{command === "learn" ? "Models" : "Model"}</dt>
				<dd className="text-ink">
					{command === "prepass" ? (
						modelText(config.cheap)
					) : plan?.kind === "ready" ? (
						<>
							{plan.plan.models.map((model) => (
								<span key={model.role} className="block">
									{learnModelText(model)}
								</span>
							))}
							<span className="block text-ink-soft">{learnTotalText(plan.plan)}</span>
						</>
					) : (
						<span className="text-muted">{LEARN_PLANNING}</span>
					)}
				</dd>
				<dt className="text-muted">Budget</dt>
				<dd className="text-ink">{budgetLine(config.budgetUsd)}</dd>
				<dt className="text-muted">Spent</dt>
				<dd className="text-ink">{moneyText(pipeline.spend)}</dd>
			</dl>
			{setAside && <Note tone="warn">{setAside}</Note>}
			{problem && <Note tone="error">{problem}</Note>}
			{plan?.kind === "error" && <Note tone="error">{plan.message}</Note>}
			{busy && <Note tone="warn">{busy}</Note>}
			{error && <Note tone="error">{error}</Note>}
		</Dialog>
	);
}

/**
 * The learn plan for `holdout` (null: none to ask for), asked again once the
 * field rests and when the novel's revision moves. Null until the answer for
 * the holdout now typed has come, so no number made for another holdout shows.
 */
function useLearnPlan(
	novel: string,
	holdout: number | null,
): { kind: "ready"; plan: LearnPlan } | { kind: "error"; message: string } | null {
	const { revision } = layout.useLoaderData();
	const key = holdout === null ? null : JSON.stringify([novel, holdout, revision]);
	const [answer, setAnswer] = useState<{
		key: string;
		state: { kind: "ready"; plan: LearnPlan } | { kind: "error"; message: string };
	} | null>(null);
	useEffect(() => {
		if (key === null || holdout === null) return;
		let current = true;
		const timer = setTimeout(() => {
			planLearnRun({ data: { novel, holdout } })
				.then((plan) => {
					if (current) setAnswer({ key, state: { kind: "ready", plan } });
				})
				.catch((failure: unknown) => {
					if (current) {
						setAnswer({ key, state: { kind: "error", message: startProblemText(failure) } });
					}
				});
		}, PLAN_DEBOUNCE_MS);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [novel, holdout, key]);
	return answer !== null && answer.key === key ? answer.state : null;
}

// The configured engine for a model of the same family ("claude-…", "gpt-…"), or
// null when no configured block uses that family. The browser never gets the
// price table, so the novel's own choices say which engine runs which models.
function engineFor(model: string, choices: ModelChoice[]): string | null {
	const family = (id: string) => id.split("-")[0];
	return choices.find((choice) => family(choice.model) === family(model))?.engine ?? null;
}

// A whole number from a field, or null when it is not one.
function wholeNumber(text: string): number | null {
	const value = Number(text.trim());
	return text.trim() !== "" && Number.isInteger(value) ? value : null;
}

/** The translate and eval dialogs' fields, as typed. */
type Fields = {
	from: string;
	to: string;
	limit: string;
	retryFlagged: boolean;
	retryRefused: boolean;
	judge: boolean;
	model: string;
	effort: Effort;
	concurrency: string;
	budget: string;
};

// The run request the fields describe, or the sentence that says which field is wrong.
function buildRequest(
	command: "translate" | "eval",
	fields: Fields,
	pipeline: Pipeline,
	config: Settings["config"],
): { request: PlanRequest } | { error: string } {
	const base = config.translate;
	const choices = [config.translate, config.cheap, ...(config.fallback ? [config.fallback] : [])];
	const concurrency = wholeNumber(fields.concurrency);
	if (concurrency === null || concurrency < 1 || concurrency > 64) {
		return { error: "Chapters at once must be a whole number from 1 to 64." };
	}
	const budget = parseBudget(fields.budget);
	if ("error" in budget) return { error: budget.error };
	if (budget.budgetUsd === null && config.budgetUsd !== null) return { error: KEEP_CAP_TEXT };

	const engine = engineFor(fields.model, choices);
	const run: RunOverrides = {
		...(fields.model !== base.model && { model: fields.model }),
		...(fields.model !== base.model && engine !== null && engine !== base.engine && { engine }),
		...(fields.effort !== base.effort && { effort: fields.effort }),
		...(concurrency !== config.concurrency && { concurrency }),
		...(budget.budgetUsd !== null &&
			budget.budgetUsd !== config.budgetUsd && { budgetUsd: budget.budgetUsd }),
	};
	if (command === "eval") return { request: { command, judge: fields.judge, run } };

	const first = pipeline.numbers.align.start;
	const last = pipeline.numbers.import.raw;
	let range: { from: number; to: number } | null = null;
	if (fields.from !== String(first) || fields.to !== String(last)) {
		const from = wholeNumber(fields.from) ?? 0;
		const to = wholeNumber(fields.to) ?? 0;
		const problem = rangeProblem(from, to, last);
		if (problem !== null) return { error: problem };
		range = { from, to };
	}
	let limit: number | null = null;
	if (fields.limit.trim() !== "") {
		limit = wholeNumber(fields.limit);
		if (limit === null || limit < 1) return { error: LIMIT_PROBLEM };
	}
	return {
		request: {
			command,
			range,
			limit,
			retryFlagged: fields.retryFlagged,
			retryRefused: fields.retryRefused,
			run,
		},
	};
}

// The request without chapters at once, which a plan does not use. The budget stays: the
// plan's revision covers it, so a start whose budget the plan did not see is refused (U41).
function withoutConcurrency(request: PlanRequest): PlanRequest {
	const { concurrency: _concurrency, ...run } = request.run;
	return { ...request, run };
}

/** Where a plan stands: on its way, ready, or refused with the server's sentence. */
export type PlanState =
	| { kind: "loading" }
	| { kind: "ready"; plan: Plan }
	| { kind: "error"; message: string };

/**
 * The plan for `request` in `novel`, fetched again once the fields rest, when
 * the novel's revision moves (the layout polls it), and on `replan`. An answer
 * counts only for the novel, request, revision and attempt it was made for:
 * until the current one has its own answer the state is `loading`, so no
 * prompt or cost made for other fields or an older novel is shown or started on.
 */
export function usePlan(
	novel: string,
	request: PlanRequest | null,
): { state: PlanState; replan: () => void } {
	const { revision } = layout.useLoaderData();
	const [attempt, setAttempt] = useState(0);
	// The effect runs when the key's content changes, not on every render's new object.
	const key = request === null ? null : JSON.stringify([novel, request, revision, attempt]);
	const [answer, setAnswer] = useState<{ key: string; state: PlanState } | null>(null);
	const latest = useRef(request);
	latest.current = request;
	useEffect(() => {
		const planned = latest.current;
		if (key === null || planned === null) return;
		let current = true;
		const timer = setTimeout(() => {
			planRun({ data: { novel, request: planned } })
				.then((plan) => current && setAnswer({ key, state: { kind: "ready", plan } }))
				.catch(
					(failure: unknown) =>
						current &&
						setAnswer({ key, state: { kind: "error", message: startProblemText(failure) } }),
				);
		}, PLAN_DEBOUNCE_MS);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [novel, key]);
	const state: PlanState =
		answer !== null && answer.key === key ? answer.state : { kind: "loading" };
	return { state, replan: () => setAttempt((n) => n + 1) };
}

function PlannedDialog({
	command,
	novel,
	pipeline,
	settings,
	busy,
	onClose,
}: DialogProps & { command: "translate" | "eval" }) {
	const { config, models } = settings;
	const choices = [config.translate, config.cheap, ...(config.fallback ? [config.fallback] : [])];
	const counts = pipeline.numbers.translate;
	const [fields, setFields] = useState<Fields>({
		from: String(pipeline.numbers.align.start),
		to: String(pipeline.numbers.import.raw),
		limit: "",
		retryFlagged: false,
		retryRefused: false,
		judge: false,
		model: config.translate.model,
		effort: config.translate.effort,
		concurrency: String(config.concurrency),
		budget: config.budgetUsd === null ? "" : String(config.budgetUsd),
	});
	const set = <K extends keyof Fields>(key: K, value: Fields[K]) =>
		setFields((current) => ({ ...current, [key]: value }));

	const built = buildRequest(command, fields, pipeline, config);
	// Planning ignores chapters at once, so typing in it does not plan again; a budget does.
	const planned = "request" in built ? withoutConcurrency(built.request) : null;
	const { state: plan, replan } = usePlan(novel, planned);
	const { start, error, pending } = useStart(novel, onClose, replan);
	const offered = models.filter((model) => engineFor(model, choices) !== null);

	return (
		<Dialog
			open
			onClose={onClose}
			title={DIALOG_TITLES[command]}
			actions={
				<Actions
					command={command}
					onClose={onClose}
					onStart={() =>
						"request" in built &&
						plan.kind === "ready" &&
						void start(confirmedRequest(built.request, plan.plan))
					}
					pending={pending}
					blocked={
						busy !== null ||
						!("request" in built) ||
						plan.kind !== "ready" ||
						plan.plan.noEngine !== null
					}
				/>
			}
		>
			{command === "eval" && <p className="text-ink">{ABOUT_EVAL}</p>}
			{command === "translate" && (
				<fieldset className="space-y-2">
					<legend className="mb-1 font-medium text-ink-soft">Chapters</legend>
					<div className="flex flex-wrap items-center gap-2">
						<label htmlFor="plan-from" className="text-muted">
							from
						</label>
						<NumberInput id="plan-from" value={fields.from} onChange={(v) => set("from", v)} />
						<label htmlFor="plan-to" className="text-muted">
							to
						</label>
						<NumberInput id="plan-to" value={fields.to} onChange={(v) => set("to", v)} />
						<label htmlFor="plan-limit" className="ml-3 text-muted">
							at most
						</label>
						<NumberInput
							id="plan-limit"
							value={fields.limit}
							placeholder="all"
							onChange={(v) => set("limit", v)}
						/>
					</div>
					{counts.flagged > 0 && (
						<Check
							checked={fields.retryFlagged}
							onChange={(v) => set("retryFlagged", v)}
							label={retryFlaggedLabel(counts.flagged)}
						/>
					)}
					{counts.refused > 0 && (
						<Check
							checked={fields.retryRefused}
							onChange={(v) => set("retryRefused", v)}
							label={retryRefusedLabel(counts.refused)}
						/>
					)}
				</fieldset>
			)}
			{command === "eval" && (
				<Check checked={fields.judge} onChange={(v) => set("judge", v)} label={JUDGE_LABEL} />
			)}

			<div className="grid grid-cols-[1fr_auto_auto] gap-3">
				<div>
					<label htmlFor="plan-model" className="mb-1 block text-muted text-xs">
						Model
					</label>
					<select
						id="plan-model"
						className={`${INPUT_CLASS} w-full`}
						value={fields.model}
						onChange={(event) => set("model", event.target.value)}
					>
						{offered.map((model) => (
							<option key={model} value={model}>
								{model}
							</option>
						))}
					</select>
				</div>
				<div>
					<label htmlFor="plan-effort" className="mb-1 block text-muted text-xs">
						Effort
					</label>
					<select
						id="plan-effort"
						className={INPUT_CLASS}
						value={fields.effort}
						onChange={(event) => {
							const effort = EFFORTS.find((e) => e === event.target.value);
							if (effort) set("effort", effort);
						}}
					>
						{EFFORTS.map((effort) => (
							<option key={effort} value={effort}>
								{effort}
							</option>
						))}
					</select>
				</div>
				<div>
					<label htmlFor="plan-concurrency" className="mb-1 block text-muted text-xs">
						Chapters at once
					</label>
					<NumberInput
						id="plan-concurrency"
						value={fields.concurrency}
						onChange={(v) => set("concurrency", v)}
					/>
				</div>
			</div>

			<div>
				<label htmlFor="plan-budget" className="mb-1 block text-muted text-xs">
					Budget in dollars
				</label>
				<input
					id="plan-budget"
					inputMode="decimal"
					placeholder="no cap"
					aria-describedby="plan-budget-note"
					className={`${INPUT_CLASS} tabular w-28`}
					value={fields.budget}
					onChange={(event) => set("budget", event.target.value)}
				/>
				<p id="plan-budget-note" className="mt-1 text-muted text-xs">
					{budgetHint(pipeline.spend)}
				</p>
			</div>

			<div aria-live="polite" className="space-y-2 border-rule border-t pt-3">
				{"error" in built ? (
					<Note tone="error">{built.error}</Note>
				) : plan.kind === "loading" ? (
					<Note tone="quiet">Working out what this run will send…</Note>
				) : plan.kind === "error" ? (
					<Note tone="error">{plan.message}</Note>
				) : (
					<PlanSummary plan={plan.plan} />
				)}
			</div>
			{busy && <Note tone="warn">{busy}</Note>}
			{error && <Note tone="error">{error}</Note>}
		</Dialog>
	);
}

function PlanSummary({ plan }: { plan: Plan }) {
	const skipped = needsPrepassText(plan.needsPrepass.length);
	return (
		<>
			{/* With no usable engine Start stays disabled; this says why and what to set up (U78). */}
			{plan.jobs > 0 && plan.noEngine !== null ? (
				<Note tone="error">{plan.noEngine}</Note>
			) : (
				<p className="tabular font-medium text-ink">{planText(plan)}</p>
			)}
			{plan.jobs > 0 && plan.noEngine === null && (
				<p className="text-ink-soft">Sent {routesText(plan.routes)}.</p>
			)}
			{restampLines(plan).map((line) => (
				<p key={line} className="tabular text-ink-soft">
					{line}
				</p>
			))}
			{plan.judge && <p className="tabular text-ink">{judgePlanText(plan.judge)}</p>}
			{plan.budgetUsd === null ? (
				<Note tone="warn">{NO_BUDGET_TEXT}</Note>
			) : (
				<p className="tabular text-ink-soft">{budgetLine(plan.budgetUsd)}</p>
			)}
			{skipped && <Note tone="warn">{skipped}</Note>}
			{plan.prompt && (
				<details className="group">
					<summary className="cursor-pointer text-indigo">{PROMPT_LABEL}</summary>
					<div className="mt-2 max-h-72 space-y-3 overflow-auto rounded-md bg-sunk p-3">
						<p className="text-muted text-xs">Sent with every chapter</p>
						<pre className="whitespace-pre-wrap break-words font-sans text-ink-soft text-xs">
							{plan.prompt.prefix}
						</pre>
						<p className="text-muted text-xs">For chapter {plan.prompt.rawIndex}</p>
						<pre className="whitespace-pre-wrap break-words font-sans text-ink-soft text-xs">
							{plan.prompt.body}
						</pre>
					</div>
				</details>
			)}
		</>
	);
}

function NumberInput({
	id,
	value,
	onChange,
	placeholder,
	describedBy,
}: {
	id: string;
	value: string;
	onChange: (value: string) => void;
	placeholder?: string;
	describedBy?: string;
}) {
	return (
		<input
			id={id}
			inputMode="numeric"
			aria-describedby={describedBy}
			className={`${INPUT_CLASS} tabular w-20`}
			value={value}
			placeholder={placeholder}
			onChange={(event) => onChange(event.target.value)}
		/>
	);
}

function Check({
	checked,
	onChange,
	label,
}: {
	checked: boolean;
	onChange: (checked: boolean) => void;
	label: string;
}) {
	return (
		<label className="flex items-start gap-2 text-ink">
			<input
				type="checkbox"
				className="mt-1 accent-indigo"
				checked={checked}
				onChange={(event) => onChange(event.target.checked)}
			/>
			<span>{label}</span>
		</label>
	);
}
