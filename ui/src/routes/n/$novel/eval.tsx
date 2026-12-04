// `/n/$novel/eval`: the eval reports, newest first, and the chosen one
// rendered (DESIGN section 9, "Eval"). The cost facts come from the published
// record (`EvalFacts`, with its estimate flag) and sit at the top, in place of
// the report's own cost section; each held-out chapter links to the reader with
// the eval translation selected. "Run eval…"
// starts an eval through `startRun` with the plan's revision as `confirmed`, so
// the run panel above shows it like any other run.

import { createFileRoute, getRouteApi, Link } from "@tanstack/react-router";
import { useState } from "react";
import type { EvalFacts } from "../../../../../src/app/index.ts";
import { getEvalReport, getEvalReports } from "../../../api/novel.ts";
import { Banner } from "../../../components/banner.tsx";
import { Button } from "../../../components/button.tsx";
import { Card } from "../../../components/card.tsx";
import { Dialog } from "../../../components/dialog.tsx";
import { Markdown } from "../../../components/markdown.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { confirmedRequest, usePlan, useStart } from "../../../components/start-dialogs.tsx";
import { reportBody } from "../../../shared/eval-report.ts";
import { lockText, modelText, routesText } from "../../../shared/words.ts";
import {
	BUSY_TEXT,
	budgetLine,
	chapterLink,
	EVAL_INTRO,
	evalPlanText,
	factRows,
	JUDGE_HINT,
	JUDGE_LABEL,
	judgePlanText,
	LEARN_FIRST_TEXT,
	modelsText,
	NO_REPORTS_TEXT,
	needsNotesText,
	PLANNING_TEXT,
	RUN_EVAL_LABEL,
	ranText,
	reportName,
	reportWhen,
	SIDE_BY_SIDE_HINT,
	SIDE_BY_SIDE_TITLE,
	START_EVAL_LABEL,
	staleReportText,
} from "../../../shared/words-eval.ts";
import { restampLines } from "../../../shared/words-pipeline.ts";

const layout = getRouteApi("/n/$novel");

/** The eval page's search params: the report to show (the newest when absent). */
type EvalSearch = { run?: number };

/** The eval page. */
export const Route = createFileRoute("/n/$novel/eval")({
	validateSearch: (search: Record<string, unknown>): EvalSearch => {
		const run = Number(search.run);
		return Number.isSafeInteger(run) && run > 0 ? { run } : {};
	},
	loaderDeps: ({ search }) => ({ run: search.run }),
	loader: async ({ params, deps }) => {
		const reports = await getEvalReports({ data: { novel: params.novel } });
		// A run id that has no report (an old link) shows the newest one instead.
		const chosen = reports.find((r) => r.runId === deps.run) ?? reports[0];
		const report = chosen
			? await getEvalReport({ data: { novel: params.novel, runId: chosen.runId } })
			: null;
		return { reports, report };
	},
	component: EvalPage,
});

type Report = Awaited<ReturnType<typeof getEvalReport>>;

function EvalPage() {
	const { reports, report } = Route.useLoaderData();
	const { novel } = Route.useParams();
	return (
		<div className="space-y-6">
			<header className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
				<div className="max-w-prose">
					<h2 className="font-serif text-3xl text-ink">Eval</h2>
					<p className="mt-1.5 text-ink-soft leading-relaxed">{EVAL_INTRO}</p>
				</div>
				<EvalStart novel={novel} />
			</header>

			{report === null ? (
				<Card>
					<p className="text-ink-soft leading-relaxed">{NO_REPORTS_TEXT}</p>
				</Card>
			) : (
				<>
					{reports.length > 1 && (
						<nav aria-label="Reports">
							<ul className="flex flex-wrap gap-2">
								{reports.map((r) => {
									const current = r.runId === report.runId;
									return (
										<li key={r.runId}>
											<Link
												to="/n/$novel/eval"
												params={{ novel }}
												search={{ run: r.runId }}
												aria-current={current ? "page" : undefined}
												className={`block rounded-md border px-3 py-1.5 text-sm transition-colors ${current ? "border-indigo bg-indigo-soft text-ink" : "border-rule bg-surface text-ink-soft hover:border-ink-soft hover:text-ink"}`}
											>
												<span className="font-medium">{reportName(r.runId)}</span>
												<span className="ml-2 text-muted text-xs">{reportWhen(r)}</span>
											</Link>
										</li>
									);
								})}
							</ul>
						</nav>
					)}
					<ReportView
						novel={novel}
						report={report}
						when={reports.find((r) => r.runId === report.runId)}
					/>
				</>
			)}
		</div>
	);
}

function ReportView({
	novel,
	report,
	when,
}: {
	novel: string;
	report: Report;
	when: { startedAt: string; outcome: string | null } | undefined;
}) {
	const { facts } = report;
	return (
		<article
			aria-label={`Report for ${reportName(report.runId).toLowerCase()}`}
			className="rounded-lg border border-rule bg-surface"
		>
			<header className="border-rule border-b px-6 pt-5 pb-4">
				<h3 className="font-serif text-2xl text-ink">
					Report for {reportName(report.runId).toLowerCase()}
				</h3>
				<p className="mt-1 text-muted text-sm">
					{[when && ranText(reportWhen(when)), facts?.models && modelsText(facts.models)]
						.filter(Boolean)
						.join(" ")}
				</p>
			</header>
			{facts && <Facts facts={facts} />}
			{report.reason !== null && (
				<div className="border-rule border-b px-6 py-4">
					<Banner tone="warn">{staleReportText(report.reason)}</Banner>
				</div>
			)}
			{report.chapters.length > 0 && (
				<section className="border-rule border-b px-6 py-4">
					<h4 className="font-medium text-ink text-sm">{SIDE_BY_SIDE_TITLE}</h4>
					<p className="mt-0.5 text-muted text-sm">{SIDE_BY_SIDE_HINT}</p>
					<ul className="mt-3 flex flex-wrap gap-2">
						{report.chapters.map((rawIndex) => (
							<li key={rawIndex}>
								<ReaderLink novel={novel} runId={report.runId} rawIndex={rawIndex} />
							</li>
						))}
					</ul>
				</section>
			)}
			<div className="px-6 py-5 [&_h2:first-child]:mt-0">
				<Markdown text={reportBody(report.markdown)} />
			</div>
		</article>
	);
}

// The cost facts: the two numbers an owner decides on first, then the two that explain them.
function Facts({ facts }: { facts: EvalFacts }) {
	return (
		<dl className="grid grid-cols-2 border-rule border-b lg:grid-cols-4">
			{factRows(facts).map((fact, i) => (
				<div
					key={fact.label}
					className={`px-6 py-4 ${i > 0 ? "lg:border-rule lg:border-l" : ""} ${i % 2 === 1 ? "border-rule border-l" : ""} ${i > 1 ? "border-rule border-t lg:border-t-0" : ""}`}
				>
					<dt className="text-muted text-xs">{fact.label}</dt>
					<dd className={`tabular mt-1 font-serif text-ink ${i < 2 ? "text-3xl" : "text-xl"}`}>
						{fact.value}
					</dd>
					<dd className="mt-0.5 text-muted text-xs">{fact.note}</dd>
				</div>
			))}
		</dl>
	);
}

// A held-out chapter in the reader with this run's saved eval translation selected.
function ReaderLink({
	novel,
	runId,
	rawIndex,
}: {
	novel: string;
	runId: number;
	rawIndex: number;
}) {
	return (
		<Link
			to="/n/$novel/chapters/$index"
			params={{ novel, index: String(rawIndex) }}
			search={{ purpose: "eval", run: runId }}
			className="tabular block rounded-md border border-rule px-3 py-1 text-ink text-sm transition-colors hover:border-indigo hover:text-indigo"
		>
			{chapterLink(rawIndex)}
		</Link>
	);
}

// "Run eval…" and its confirmation: what it will send and cost, the budget,
// and the judge choice. Disabled, with the reason, while it cannot start.
function EvalStart({ novel }: { novel: string }) {
	const { pipeline, lock } = layout.useLoaderData();
	const { activity } = useNovelEvents();
	const [open, setOpen] = useState(false);
	const learn = pipeline.steps.find((step) => step.id === "learn");
	const engineProblem = pipeline.steps.find((step) => step.id === "eval")?.engineProblem ?? null;
	const why =
		learn?.state !== "done"
			? LEARN_FIRST_TEXT
			: (engineProblem ?? (activity !== null ? BUSY_TEXT : lockText(lock)));
	return (
		<div className="flex max-w-xs flex-col items-end gap-1.5">
			<Button variant="primary" disabled={why !== null} onClick={() => setOpen(true)}>
				{RUN_EVAL_LABEL}
			</Button>
			{why && <p className="text-right text-muted text-xs leading-relaxed">{why}</p>}
			{open && <StartDialog novel={novel} spend={pipeline.spend} onClose={() => setOpen(false)} />}
		</div>
	);
}

function StartDialog({
	novel,
	spend,
	onClose,
}: {
	novel: string;
	spend: { totalUsd: number; hasEstimate: boolean; budgetUsd: number | null };
	onClose: () => void;
}) {
	const [judge, setJudge] = useState(false);

	// The plan reads only: no lock, no write, no engine call. It is made again when the judge
	// box changes, since judging adds paid calls, when the novel moves, and after a refused
	// start; Start waits for the plan of this choice and sends its revision.
	const request = { command: "eval", judge, run: {} } as const;
	const { state: planState, replan } = usePlan(novel, request);
	const plan = planState.kind === "ready" ? planState.plan : null;
	// The budget the run starts under, as the plan states it once there is one.
	const budget = plan === null ? spend : { ...spend, budgetUsd: plan.budgetUsd };
	const { start, error, pending: starting } = useStart(novel, onClose, replan);

	return (
		<Dialog
			open
			onClose={onClose}
			title="Run the eval"
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						disabled={plan === null || starting}
						onClick={() => plan !== null && void start(confirmedRequest(request, plan))}
					>
						{START_EVAL_LABEL}
					</Button>
				</>
			}
		>
			{planState.kind === "loading" && <p className="text-muted">{PLANNING_TEXT}</p>}
			{planState.kind === "error" && (
				<p role="alert" className="text-brick">
					{planState.message}
				</p>
			)}
			{plan && (
				<>
					<p className="text-base text-ink">{evalPlanText(plan)}</p>
					{restampLines(plan).map((line) => (
						<p key={line} className="text-ink-soft">
							{line}
						</p>
					))}
					<p className="text-muted">
						{plan.jobs > 0 ? `Sent ${routesText(plan.routes)}.` : modelText(plan.choice)}
					</p>
					{plan.judge && (
						<p className="text-ink">
							{judgePlanText(plan.judge)}{" "}
							<span className="text-muted">({modelText(plan.judge.choice)})</span>
						</p>
					)}
					{plan.needsPrepass.length > 0 && (
						<Banner tone="warn">{needsNotesText(plan.needsPrepass.length)}</Banner>
					)}
				</>
			)}
			<p className={budget.budgetUsd === null ? "text-ochre" : "text-ink-soft"}>
				{budgetLine(budget)}
			</p>
			<label className="flex items-start gap-2.5 pt-1">
				<input
					type="checkbox"
					checked={judge}
					onChange={(event) => setJudge(event.target.checked)}
					className="mt-1 accent-indigo"
				/>
				<span>
					<span className="text-ink">{JUDGE_LABEL}</span>
					<span className="mt-0.5 block text-muted">{JUDGE_HINT}</span>
				</span>
			</label>
			{error && (
				<p role="alert" className="text-brick">
					{error}
				</p>
			)}
		</Dialog>
	);
}
