// The reader's parts (DESIGN sections 9 and 10): the side-by-side columns, the
// notices for flagged, refused and blocked chapters, and the confirmation that
// sends chapters again. The chapter table uses the same confirmation for
// "Redo flagged chapters". Every start goes through `startRun`, so the safety
// rules on the server decide what is sent.

import { getRouteApi, useRouter } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import type { getChapter } from "../api/chapters.ts";
import { startRun } from "../api/runs.ts";
import { lockText } from "../shared/words.ts";
import {
	BUSY_TEXT,
	budgetLine,
	columnName,
	ESTIMATE_NOTE,
	fanWithheldText,
	missingText,
	PLANNING_TEXT,
	planText,
	type StartWords,
} from "../shared/words-chapters.ts";
import { restampLines, startProblemText } from "../shared/words-pipeline.ts";
import { Button } from "./button.tsx";
import { Dialog } from "./dialog.tsx";
import { useNovelEvents } from "./novel-events.tsx";
import { Prose } from "./prose.tsx";
import { confirmedRequest, type PlanRequest, usePlan } from "./start-dialogs.tsx";

const layout = getRouteApi("/n/$novel");

/** What the reader shows for one chapter, as `getChapter` sends it. */
export type ReaderChapter = Awaited<ReturnType<typeof getChapter>>["chapter"];

/** A chapter the reader may show text of: every state but blocked. */
export type ReadableChapter = Exclude<ReaderChapter, { state: "blocked" }>;

/**
 * A translate run over `range` that sends only its flagged chapters again
 * (`retry: "flagged"`), leaving untranslated ones alone, or declined ones to
 * a provider that has not declined them (`retry: "refused"`). The step never
 * sends a blocked chapter.
 */
export function retryRequest(
	range: { from: number; to: number },
	retry: "flagged" | "refused",
): PlanRequest {
	return {
		command: "translate",
		range,
		limit: null,
		retryFlagged: retry === "flagged",
		retryRefused: retry === "refused",
		onlyFlagged: retry === "flagged",
		run: {},
	};
}

/**
 * Why nothing can start in this novel now (its own run or task, or another
 * process holding it), or null when it is free.
 */
export function useBusy(): string | null {
	const { lock } = layout.useLoaderData();
	const { activity } = useNovelEvents();
	return activity !== null || lockText(lock) !== null ? BUSY_TEXT : null;
}

const NOTICE_RIBBONS = {
	warn: "bg-ochre",
	declined: "bg-plum",
	danger: "bg-brick",
	quiet: "bg-rule",
};

/** A notice about the chapter, with a ribbon down its edge in the colour of its state. */
export function Notice({
	tone,
	title,
	children,
	action,
	label,
}: {
	tone: keyof typeof NOTICE_RIBBONS;
	title: string;
	children?: ReactNode;
	/** A button at the bottom. */
	action?: ReactNode;
	/** The region's name for assistive technology and tests. */
	label: string;
}) {
	return (
		<section
			aria-label={label}
			className="relative overflow-hidden rounded-lg border border-rule bg-surface py-4 pr-5 pl-7"
		>
			<span aria-hidden className={`absolute inset-y-0 left-0 w-1.5 ${NOTICE_RIBBONS[tone]}`} />
			<h2 className="font-serif text-ink text-lg">{title}</h2>
			{children && <div className="mt-1.5 space-y-2 text-ink-soft leading-relaxed">{children}</div>}
			{action && <div className="mt-4">{action}</div>}
		</section>
	);
}

/** A list of findings in words, as the checks describe them. */
export function Findings({ items, muted = false }: { items: string[]; muted?: boolean }) {
	return (
		<ul className={`list-disc space-y-1 pl-5 ${muted ? "text-muted text-sm" : "text-ink"}`}>
			{items.map((item) => (
				<li key={item}>{item}</li>
			))}
		</ul>
	);
}

type Column = {
	id: "raw" | "machine" | "fan";
	name: string;
	/** `lang` of the text: the source language for raw, English otherwise. */
	lang: string;
	parts: { key: string; title: string | null; text: string }[];
};

// A translation starts with "# <title>" (the prompt asks for it); the reader shows that line as the column's title.
function splitHeading(text: string): { title: string | null; text: string } {
	const trimmed = text.trimStart();
	const match = /^#[ \t]+(.+)(?:\r?\n|$)/.exec(trimmed);
	return match?.[1]
		? { title: match[1].trim(), text: trimmed.slice(match[0].length) }
		: { title: null, text };
}

// The columns a readable chapter has; one with nothing to show is left out.
function columnsOf(chapter: ReadableChapter): Column[] {
	const columns: Column[] = [
		{
			id: "raw",
			name: columnName("raw", chapter.lang),
			lang: chapter.lang,
			parts: [{ key: "raw", title: chapter.raw.title, text: chapter.raw.text }],
		},
	];
	if (chapter.machine) {
		columns.push({
			id: "machine",
			name: columnName("machine", chapter.lang, chapter.purpose),
			lang: "en",
			parts: [{ key: "machine", ...splitHeading(chapter.machine.text) }],
		});
	}
	if (chapter.fan.length > 0) {
		columns.push({
			id: "fan",
			name: columnName("fan", chapter.lang),
			lang: "en",
			parts: chapter.fan.map((fan) => ({
				key: `fan-${fan.index}`,
				title: fan.title,
				text: fan.text,
			})),
		});
	}
	return columns;
}

// Lines in place of the columns that collapsed, so a missing column is explained, not just absent.
function missingLines(chapter: ReadableChapter): string[] {
	const lines: string[] = [];
	if (!chapter.machine && (chapter.state === "pending" || chapter.purpose === "eval")) {
		lines.push(missingText("machine", chapter.purpose));
	}
	if (chapter.fanWithheld !== null) lines.push(fanWithheldText(chapter.fanWithheld));
	else if (chapter.fan.length === 0 && chapter.fanChapters > 0)
		lines.push(missingText("fan", chapter.purpose));
	return lines;
}

const HIDDEN_KEY = "tsuzuki:reader-hidden";
type ColumnId = Column["id"];
const COLUMN_IDS: ColumnId[] = ["raw", "machine", "fan"];

// Which columns this browser hides. A convenience only: losing it shows every column.
function readHidden(): ColumnId[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]");
		return Array.isArray(stored) ? COLUMN_IDS.filter((id) => stored.includes(id)) : [];
	} catch {
		return [];
	}
}

function writeHidden(hidden: ColumnId[]): void {
	try {
		localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden));
	} catch {
		// Remembered for this page only.
	}
}

// Literal class names, so Tailwind finds them.
const GRIDS: Record<number, string> = {
	1: "max-w-[44rem]",
	2: "lg:grid-cols-2",
	3: "lg:grid-cols-3",
};

/**
 * Raw text, machine translation and fan translation side by side. They sit in
 * one grid and the page scrolls, so the columns scroll together. A column with
 * nothing to show collapses; the owner can hide others (remembered in this browser).
 */
export function ReaderColumns({ chapter }: { chapter: ReadableChapter }) {
	const [hidden, setHidden] = useState<ColumnId[]>([]);
	useEffect(() => setHidden(readHidden()), []);
	const columns = columnsOf(chapter);
	const shown = columns.filter((column) => !hidden.includes(column.id));
	const visible = shown.length > 0 ? shown : columns;
	const toggle = (id: ColumnId) => {
		const next = hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id];
		setHidden(next);
		writeHidden(next);
	};

	return (
		<div className="space-y-4">
			{(columns.length > 1 || missingLines(chapter).length > 0) && (
				<div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
					<div className="space-y-0.5 text-muted text-sm">
						{missingLines(chapter).map((line) => (
							<p key={line}>{line}</p>
						))}
					</div>
					{columns.length > 1 && (
						<fieldset className="flex flex-wrap items-center gap-1.5">
							<legend className="sr-only">Columns to show</legend>
							{columns.map((column) => {
								const on = visible.includes(column);
								return (
									<button
										key={column.id}
										type="button"
										aria-pressed={on}
										disabled={on && visible.length === 1}
										onClick={() => toggle(column.id)}
										className={`rounded-full border px-3 py-1 text-xs transition-colors disabled:cursor-default ${on ? "border-indigo/40 bg-indigo-soft text-indigo" : "border-rule text-muted hover:text-ink"}`}
									>
										{column.name}
									</button>
								);
							})}
						</fieldset>
					)}
				</div>
			)}
			<div className={`grid gap-x-10 gap-y-10 ${GRIDS[visible.length] ?? ""}`}>
				{visible.map((column) => (
					<section key={column.id} aria-label={column.name} className="min-w-0">
						<h2 className="sticky top-0 z-10 mb-4 border-rule border-b bg-paper py-2 text-muted text-xs">
							{column.name}
						</h2>
						<div className="space-y-8">
							{column.parts.map((part) => (
								<article key={part.key} className="space-y-4">
									{part.title && (
										<h3 lang={column.lang} className="font-serif text-ink text-xl leading-snug">
											{part.title}
										</h3>
									)}
									<Prose text={part.text} lang={column.lang} />
								</article>
							))}
						</div>
					</section>
				))}
			</div>
		</div>
	);
}

/**
 * Asks before a paid translate run starts: what it would send and cost
 * (`usePlan`, which sends and saves nothing, planned again when the novel
 * moves), the budget, then `startRun` with the plan's revision as `confirmed`.
 * A refusal is shown here, the dialog stays open and plans again. Mount it
 * only while it is open; it plans the request it was mounted with.
 */
export function StartDialog({
	novel,
	words,
	request: initial,
	onClose,
}: {
	novel: string;
	words: StartWords;
	request: PlanRequest;
	onClose: () => void;
}) {
	const router = useRouter();
	const { summary } = layout.useLoaderData();
	const busy = useBusy();
	const [request] = useState(initial);
	const { state, replan } = usePlan(novel, request);
	const plan = state.kind === "ready" ? state.plan : null;
	const [error, setError] = useState<string | null>(null);
	const [starting, setStarting] = useState(false);

	const start = async () => {
		if (plan === null) return;
		setStarting(true);
		setError(null);
		try {
			await startRun({ data: { novel, request: confirmedRequest(request, plan) } });
			onClose();
			// The run panel sits at the top of the page; take the owner to it.
			const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
			window.scrollTo({ top: 0, behavior: still ? "auto" : "smooth" });
			void router.invalidate();
		} catch (failure) {
			// Planned again, so a start refused because the plan changed shows the new numbers.
			setError(startProblemText(failure));
			setStarting(false);
			replan();
		}
	};

	return (
		<Dialog
			open
			onClose={onClose}
			title={words.title}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						disabled={plan === null || plan.jobs + plan.blocked === 0 || starting || busy !== null}
						onClick={() => void start()}
					>
						{words.start}
					</Button>
				</>
			}
		>
			<p>{words.intro}</p>
			<div className="rounded-md bg-sunk px-4 py-3">
				{state.kind === "loading" ? (
					<p className="text-muted">{PLANNING_TEXT}</p>
				) : state.kind === "error" ? (
					<p role="alert" className="text-brick">
						{state.message}
					</p>
				) : (
					<>
						<p className="tabular text-ink">{planText(state.plan)}</p>
						{restampLines(state.plan).map((line) => (
							<p key={line} className="tabular text-ink-soft">
								{line}
							</p>
						))}
						{state.plan.jobs > 0 && <p className="text-muted">{ESTIMATE_NOTE}</p>}
					</>
				)}
				{summary.error === null && (
					<p className="text-ink-soft not-first:mt-1">
						{budgetLine(
							plan === null ? summary.spend : { ...summary.spend, budgetUsd: plan.budgetUsd },
						)}
					</p>
				)}
			</div>
			{busy && <p className="text-ochre">{busy}</p>}
			{error && (
				<p role="alert" className="text-brick">
					{error}
				</p>
			)}
		</Dialog>
	);
}
