// `/n/$novel/align`: the alignment page (DESIGN section 9). The pairs of raw
// and fan-translated chapters, low-confidence ones first; a fix by hand with a
// four-number form; a reset after a confirmation; and the paid check of weak
// pairs with the cheap model, confirmed first from its plan (`planAlignRun`:
// the model, the budget and the pairs). Every free change goes through
// `saveAlignment`, a task holding the novel's lock; the paid check is an
// `align` run started with the plan's revision, so a check whose model,
// budget or pairs changed since is refused (U70), and the run panel shows its
// cost live, with Pause and Stop, like every other run.

import { createFileRoute, getRouteApi, Link, useRouter } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import type { AlignRequest } from "../../../../../src/app/index.ts";
import type { AlignmentGroup, ChapterRange } from "../../../../../src/core/types.ts";
import { getAlignment, getSettings } from "../../../api/novel.ts";
import { planAlignRun, startRun } from "../../../api/runs.ts";
import { saveAlignment } from "../../../api/tasks.ts";
import { Badge, type BadgeTone } from "../../../components/badge.tsx";
import { Button } from "../../../components/button.tsx";
import { Card } from "../../../components/card.tsx";
import { Dialog } from "../../../components/dialog.tsx";
import { INPUT_CLASS } from "../../../components/field.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { count, lockText } from "../../../shared/words.ts";
import {
	ALIGN_FILTERS,
	type AlignFilter,
	alignBlockedText,
	alignSummaryText,
	confidenceText,
	emptyFilterText,
	FILTER_LABELS,
	FIX_NOTE,
	type FixFields,
	fixSavedText,
	METHOD_LABELS,
	noAlignmentText,
	parseFix,
	RESET_CONFIRM,
	rangeText,
	verifyConfirmText,
	verifyResultText,
	verifyUnavailableText,
} from "../../../shared/words-align.ts";
import { startProblemText } from "../../../shared/words-pipeline.ts";

const layout = getRouteApi("/n/$novel");

const isFilter = (value: unknown): value is AlignFilter =>
	ALIGN_FILTERS.some((filter) => filter === value);

/** The alignment page. `?show=all` or `?show=unpaired` widens the table; low-confidence pairs are the default. */
export const Route = createFileRoute("/n/$novel/align")({
	validateSearch: (search: Record<string, unknown>): { show?: AlignFilter } =>
		isFilter(search.show) && search.show !== "weak" ? { show: search.show } : {},
	loader: async ({ params }) => {
		const data = { novel: params.novel };
		const [alignment, settings] = await Promise.all([
			getAlignment({ data }),
			getSettings({ data }),
		]);
		const cheap = settings.config.cheap;
		const engine = settings.engines.find((e) => e.id === cheap.engine);
		return {
			alignment,
			cheap: {
				model: cheap.model,
				engine: cheap.engine,
				available: engine?.available ?? false,
				reason: engine?.reason ?? null,
			},
		};
	},
	component: AlignPage,
});

type Alignment = Awaited<ReturnType<typeof getAlignment>>;
type Group = Alignment["groups"][number];
type Fix = { raw: ChapterRange; human: ChapterRange };
type AlignPlan = Awaited<ReturnType<typeof planAlignRun>>;
type PlanState =
	| { kind: "loading" }
	| { kind: "ready"; plan: AlignPlan }
	| { kind: "error"; message: string };

// The pair check as the page starts it: no fixes, the saved pairing.
const PAIR_CHECK: AlignRequest = { command: "align", overrides: [], reset: false };

const METHOD_TONES: Record<AlignmentGroup["method"], BadgeTone> = {
	auto: "neutral",
	verified: "good",
	manual: "accent",
};

const isUnpaired = (group: Group) => group.raw === null || group.human === null;

function rowsFor(alignment: Alignment, filter: AlignFilter): Group[] {
	switch (filter) {
		case "weak":
			return alignment.weak;
		case "unpaired":
			return alignment.groups.filter(isUnpaired);
		case "all":
			return alignment.groups;
	}
}

// One call to the server: a save of the alignment, or the start of the paid check. Resolves
// with the server's answer, or null after showing the sentence of a refusal.
function useSave(novel: string) {
	const router = useRouter();
	const [pending, setPending] = useState<"fix" | "reset" | "verify" | "pair" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const act = async <T,>(kind: NonNullable<typeof pending>, send: () => Promise<T>) => {
		setPending(kind);
		setError(null);
		try {
			const result = await send();
			await router.invalidate();
			return result;
		} catch (failure) {
			setError(startProblemText(failure));
			return null;
		} finally {
			setPending(null);
		}
	};
	const save = (kind: "fix" | "reset" | "pair", input: { overrides: Fix[]; reset: boolean }) =>
		act(kind, () => saveAlignment({ data: { novel, ...input } }));
	return { act, save, pending, error };
}

function AlignPage() {
	const { novel } = Route.useParams();
	const { show = "weak" } = Route.useSearch();
	const { alignment, cheap } = Route.useLoaderData();
	const { summary, lock } = layout.useLoaderData();
	const { activity, last } = useNovelEvents();
	const { act, save, pending, error } = useSave(novel);
	// The check this page started: its run, and how many pairs were checked before it.
	const [check, setCheck] = useState<{ runId: number; before: number } | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [confirm, setConfirm] = useState<"verify" | "reset" | null>(null);
	// The plan the check dialog shows and the start confirms.
	const [plan, setPlan] = useState<PlanState>({ kind: "loading" });

	const blocked = alignBlockedText({
		busy: activity !== null && pending === null,
		busyElsewhere: lockText(lock) !== null,
	});
	const locked = blocked !== null || pending !== null;
	const rows = rowsFor(alignment, show);
	const unpaired = alignment.groups.filter(isUnpaired).length;

	async function saveFix(fix: Fix) {
		setCheck(null);
		const result = await save("fix", { overrides: [fix], reset: false });
		if (result) {
			setEditing(null);
			setNotice(fixSavedText(fix));
		}
		return result !== null;
	}

	const verified = alignment.groups.filter((g) => g.method === "verified").length;
	async function askVerify() {
		setConfirm("verify");
		setPlan({ kind: "loading" });
		try {
			setPlan({
				kind: "ready",
				plan: await planAlignRun({ data: { novel, request: PAIR_CHECK } }),
			});
		} catch (failure) {
			setPlan({ kind: "error", message: startProblemText(failure) });
		}
	}
	async function verify(confirmed: AlignPlan) {
		setConfirm(null);
		setNotice(null);
		const request = { ...PAIR_CHECK, confirmed: confirmed.revision };
		const started = await act("verify", () => startRun({ data: { novel, request } }));
		if (started?.kind === "run") setCheck({ runId: started.runId, before: verified });
	}
	// Once that run has ended, how it went; the page's data is reloaded on the end.
	const checked =
		check !== null && last?.runId === check.runId
			? verifyResultText(last, Math.max(0, verified - check.before))
			: null;

	async function reset() {
		setConfirm(null);
		setNotice(null);
		setCheck(null);
		const result = await save("reset", { overrides: [], reset: true });
		if (result) setNotice("The chapters are paired again from scratch.");
	}

	if (alignment.groups.length === 0) {
		const canPair = alignment.chapters.raw > 0 && alignment.chapters.human > 0;
		return (
			<Card title="Alignment">
				<p className="max-w-prose text-ink-soft leading-relaxed">
					{noAlignmentText(alignment.chapters)}
				</p>
				<div className="mt-4 flex flex-wrap items-center gap-4">
					{canPair ? (
						<Button
							variant="primary"
							disabled={locked}
							onClick={() => void save("pair", { overrides: [], reset: false })}
						>
							{pending === "pair" ? "Pairing…" : "Pair the chapters"}
						</Button>
					) : (
						<Link
							to="/n/$novel/import"
							params={{ novel }}
							className="font-medium text-indigo underline underline-offset-4"
						>
							Go to Import
						</Link>
					)}
					{canPair && blocked && <span className="text-muted text-sm">{blocked}</span>}
				</div>
				{error && <Problem text={error} />}
			</Card>
		);
	}

	const spend =
		summary.error === null ? summary.spend : { totalUsd: 0, hasEstimate: false, budgetUsd: null };
	const confirmText =
		plan.kind === "ready"
			? verifyConfirmText({
					weak: alignment.weak.length,
					model: plan.plan.choice.model,
					spend: { ...spend, budgetUsd: plan.plan.budgetUsd },
				})
			: null;

	return (
		<div className="space-y-6">
			<Card
				title="Alignment"
				aside={<p className="tabular text-muted text-sm">{alignSummaryText(alignment)}</p>}
			>
				<p className="max-w-prose text-ink-soft text-sm leading-relaxed">
					Each raw chapter is paired with the fan-translated chapters that tell the same part of the
					story. Tsuzuki learns names and style from these pairs. Look over the pairs it was unsure
					about, and fix any that are wrong.
				</p>

				<div className="mt-5 flex flex-wrap items-center justify-between gap-4">
					<nav aria-label="Show" className="flex flex-wrap gap-1 rounded-md bg-sunk p-1">
						{ALIGN_FILTERS.filter((f) => f !== "unpaired" || unpaired > 0).map((filter) => {
							const n =
								filter === "weak"
									? alignment.weak.length
									: filter === "unpaired"
										? unpaired
										: alignment.groups.length;
							const current = filter === show;
							return (
								<Link
									key={filter}
									to="/n/$novel/align"
									params={{ novel }}
									search={filter === "weak" ? {} : { show: filter }}
									aria-current={current ? "page" : undefined}
									className={`rounded px-3 py-1 text-sm transition-colors ${current ? "bg-surface font-medium text-ink shadow-sm" : "text-ink-soft hover:text-ink"}`}
								>
									{FILTER_LABELS[filter]} <span className="tabular text-muted">{count(n)}</span>
								</Link>
							);
						})}
					</nav>
					<div className="flex flex-wrap gap-2">
						<Button disabled={locked} onClick={() => void askVerify()}>
							{pending === "verify" ? "Starting…" : "Check weak pairs…"}
						</Button>
						<Button variant="quiet" disabled={locked} onClick={() => setConfirm("reset")}>
							{pending === "reset" ? "Resetting…" : "Reset…"}
						</Button>
					</div>
				</div>
				{blocked && <p className="mt-3 text-muted text-sm">{blocked}</p>}
				{(notice ?? checked) && (
					<p
						role="status"
						className="mt-4 rounded-md bg-moss-soft px-4 py-3 text-ink text-sm leading-relaxed"
					>
						{notice ?? checked}
					</p>
				)}
				{error && <Problem text={error} />}
			</Card>

			<Card>
				{rows.length === 0 ? (
					<div className="py-6 text-center">
						<p className="text-ink-soft">{emptyFilterText(show)}</p>
						{show !== "all" && (
							<Link
								to="/n/$novel/align"
								params={{ novel }}
								search={{ show: "all" }}
								className="mt-2 inline-block text-indigo text-sm underline underline-offset-4"
							>
								Show all {count(alignment.groups.length)} pairs
							</Link>
						)}
					</div>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full border-collapse text-sm">
							<caption className="sr-only">Pairs of raw and fan-translated chapters</caption>
							<thead>
								<tr className="text-left text-muted">
									<th scope="col" className="pb-2 font-medium">
										Raw
									</th>
									<th scope="col" aria-hidden className="w-8 pb-2" />
									<th scope="col" className="pb-2 font-medium">
										Fan translation
									</th>
									<th scope="col" className="pb-2 font-medium">
										Confidence
									</th>
									<th scope="col" className="pb-2 font-medium">
										How
									</th>
									<th scope="col" className="pb-2">
										<span className="sr-only">Fix</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{rows.map((group) => (
									<PairRow
										key={group.position}
										group={group}
										editing={editing === group.position}
										locked={locked}
										saving={pending === "fix"}
										chapters={alignment.chapters}
										onEdit={() => {
											setEditing(group.position);
											setNotice(null);
										}}
										onCancel={() => setEditing(null)}
										onSave={saveFix}
									/>
								))}
							</tbody>
						</table>
					</div>
				)}
			</Card>

			<Dialog
				open={confirm === "verify"}
				onClose={() => setConfirm(null)}
				title="Check weak pairs?"
				actions={
					<>
						<Button onClick={() => setConfirm(null)}>Cancel</Button>
						<Button
							variant="primary"
							disabled={!cheap.available || plan.kind !== "ready"}
							onClick={() => plan.kind === "ready" && void verify(plan.plan)}
						>
							Check the pairs
						</Button>
					</>
				}
			>
				{plan.kind === "loading" && <p className="text-muted">Working out what the check sends…</p>}
				{plan.kind === "error" && <p className="text-brick">{plan.message}</p>}
				{confirmText && (
					<>
						<p>{confirmText.what}</p>
						<p className="font-medium">{confirmText.money}</p>
					</>
				)}
				{!cheap.available && (
					<p className="text-brick">{verifyUnavailableText(cheap.engine, cheap.reason)}</p>
				)}
			</Dialog>

			<Dialog
				open={confirm === "reset"}
				onClose={() => setConfirm(null)}
				title="Reset the pairing?"
				actions={
					<>
						<Button onClick={() => setConfirm(null)}>Keep the pairing</Button>
						<Button variant="danger" onClick={() => void reset()}>
							Reset the pairing
						</Button>
					</>
				}
			>
				<p>{RESET_CONFIRM}</p>
			</Dialog>
		</div>
	);
}

function Problem({ text }: { text: string }) {
	return (
		<p role="alert" className="mt-4 rounded-md bg-brick-soft px-4 py-3 text-ink text-sm">
			{text}
		</p>
	);
}

// The confidence as a short bar and a number; a weak pair's bar is ochre.
function Confidence({ group }: { group: Group }) {
	if (isUnpaired(group)) return <span className="text-muted">no match</span>;
	return (
		<span className="inline-flex items-center gap-2">
			<span aria-hidden className="h-1.5 w-14 overflow-hidden rounded-full bg-sunk">
				<span
					className={`block h-full rounded-full ${group.weak ? "bg-ochre" : "bg-moss"}`}
					style={{ width: `${Math.round(group.confidence * 100)}%` }}
				/>
			</span>
			<span className={`tabular ${group.weak ? "text-ochre" : "text-ink-soft"}`}>
				{confidenceText(group.confidence)}
			</span>
		</span>
	);
}

function PairRow({
	group,
	editing,
	locked,
	saving,
	chapters,
	onEdit,
	onCancel,
	onSave,
}: {
	group: Group;
	editing: boolean;
	locked: boolean;
	saving: boolean;
	chapters: Alignment["chapters"];
	onEdit: () => void;
	onCancel: () => void;
	onSave: (fix: Fix) => Promise<boolean>;
}) {
	return (
		<>
			<tr className={`border-rule border-t ${editing ? "bg-indigo-soft/40" : ""}`}>
				<td className="tabular py-2 pr-2 text-ink">{rangeText(group.raw)}</td>
				<td aria-hidden className="py-2 text-center text-muted">
					=
				</td>
				<td className="tabular py-2 pr-4 text-ink">{rangeText(group.human)}</td>
				<td className="py-2 pr-4">
					<Confidence group={group} />
				</td>
				<td className="py-2 pr-4">
					<Badge tone={METHOD_TONES[group.method]}>{METHOD_LABELS[group.method]}</Badge>
				</td>
				<td className="py-1.5 text-right">
					{!editing && (
						<Button
							variant="quiet"
							disabled={locked}
							onClick={onEdit}
							aria-label={`Fix raw ${rangeText(group.raw)}`}
						>
							Fix
						</Button>
					)}
				</td>
			</tr>
			{editing && (
				<tr className="bg-indigo-soft/40">
					<td colSpan={6} className="px-3 pt-1 pb-4">
						<FixForm
							group={group}
							chapters={chapters}
							saving={saving}
							onCancel={onCancel}
							onSave={onSave}
						/>
					</td>
				</tr>
			)}
		</>
	);
}

// The four-number fix form. An empty "to" means the same chapter as "from".
function FixForm({
	group,
	chapters,
	saving,
	onCancel,
	onSave,
}: {
	group: Group;
	chapters: Alignment["chapters"];
	saving: boolean;
	onCancel: () => void;
	onSave: (fix: Fix) => Promise<boolean>;
}) {
	const [fields, setFields] = useState<FixFields>({
		rawFrom: String(group.raw?.from ?? ""),
		rawTo: String(group.raw?.to ?? ""),
		humanFrom: String(group.human?.from ?? ""),
		humanTo: String(group.human?.to ?? ""),
	});
	const [error, setError] = useState<string | null>(null);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const fix = parseFix(fields, chapters);
		if ("error" in fix) {
			setError(fix.error);
			return;
		}
		setError(null);
		await onSave(fix);
	};

	const box = (key: keyof FixFields, label: string) => (
		<input
			aria-label={label}
			inputMode="numeric"
			className={`${INPUT_CLASS} tabular w-16`}
			value={fields[key]}
			disabled={saving}
			onChange={(event) => setFields((current) => ({ ...current, [key]: event.target.value }))}
		/>
	);

	return (
		<form onSubmit={(event) => void submit(event)} aria-label="Fix this pair" className="space-y-3">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
				<span className="inline-flex items-center gap-2 whitespace-nowrap">
					<span className="text-ink-soft">Raw chapters</span>
					{box("rawFrom", "Raw from")}
					<span className="text-muted">to</span>
					{box("rawTo", "Raw to")}
				</span>
				<span className="inline-flex items-center gap-2 whitespace-nowrap">
					<span aria-hidden className="pr-1 font-serif text-ink text-lg">
						=
					</span>
					<span className="text-ink-soft">fan-translated chapters</span>
					{box("humanFrom", "Fan translation from")}
					<span className="text-muted">to</span>
					{box("humanTo", "Fan translation to")}
				</span>
			</div>
			<p className="max-w-prose text-muted text-sm">{FIX_NOTE}</p>
			{error && (
				<p role="alert" className="text-brick text-sm">
					{error}
				</p>
			)}
			<div className="flex gap-2">
				<Button type="submit" variant="primary" disabled={saving}>
					{saving ? "Saving…" : "Save the fix"}
				</Button>
				<Button variant="quiet" onClick={onCancel} disabled={saving}>
					Cancel
				</Button>
			</div>
		</form>
	);
}
