// `/n/$novel/chapters`: every raw chapter with its state, cost and model. One
// loader returns all rows; the filter and the search are search params, so
// they survive a reload and can be linked, and the filtering runs here in the browser.
// The `(table)` folder is a route group: it adds nothing to the URL, and keeps
// the route generator from naming this route and the reader (`$index`) alike.

import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { type MouseEvent, useDeferredValue, useMemo, useState } from "react";
import { getChapters } from "../../../../../api/chapters.ts";
import { Button } from "../../../../../components/button.tsx";
import { INPUT_CLASS } from "../../../../../components/field.tsx";
import { retryRequest, StartDialog, useBusy } from "../../../../../components/reader.tsx";
import { Table } from "../../../../../components/table.tsx";
import { count, usd } from "../../../../../shared/words.ts";
import {
	CHAPTER_FILTERS,
	type ChapterFilter,
	type ChapterRow,
	type ChapterState,
	chapterHeading,
	chaptersSummary,
	filterHint,
	isChapterFilter,
	noRowsText,
	REDO_FLAGGED_LABEL,
	redoFlaggedWords,
	rowNote,
	STATE_LABELS,
} from "../../../../../shared/words-chapters.ts";

/** What the chapter table keeps in the URL. Defaults are left out, so a plain link stays plain. */
type ChapterSearch = { filter?: Exclude<ChapterFilter, "all">; q?: string };

/** The chapter table. */
export const Route = createFileRoute("/n/$novel/chapters/(table)/")({
	validateSearch: (search: Record<string, unknown>): ChapterSearch => {
		const { filter, q } = search;
		// The router reads `?q=412` as a number.
		const query = typeof q === "string" || typeof q === "number" ? String(q).trim() : "";
		return {
			...(isChapterFilter(filter) && filter !== "all" && { filter }),
			...(query !== "" && { q: query }),
		};
	},
	loader: ({ params }) => getChapters({ data: { novel: params.novel } }),
	component: Chapters,
});

// The colour of each state's dot. Literal class names, so Tailwind finds them.
const DOTS: Record<ChapterState, string> = {
	fan: "bg-indigo",
	done: "bg-moss",
	flagged: "bg-ochre",
	refused: "bg-plum",
	blocked: "bg-brick",
	pending: "bg-rule",
};

// What the Title column shows. A blocked chapter shows no text of its own, not even its title.
const titleOf = (row: ChapterRow) =>
	row.state === "blocked" || row.title === "" ? chapterHeading(row.index) : row.title;

const matches = (row: ChapterRow, query: string) =>
	query === "" ||
	String(row.index).includes(query) ||
	titleOf(row).toLocaleLowerCase().includes(query.toLocaleLowerCase());

function Chapters() {
	const { novel } = Route.useParams();
	const rows = Route.useLoaderData();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const filter = search.filter ?? "all";
	const [text, setText] = useState(search.q ?? "");
	const query = useDeferredValue(text.trim());
	const [redo, setRedo] = useState(false);
	const busy = useBusy();

	const counts = useMemo(() => {
		const byState = new Map<ChapterFilter, number>([["all", rows.length]]);
		for (const row of rows) byState.set(row.state, (byState.get(row.state) ?? 0) + 1);
		return byState;
	}, [rows]);
	const shown = useMemo(
		() => rows.filter((row) => (filter === "all" || row.state === filter) && matches(row, query)),
		[rows, filter, query],
	);
	const flagged = rows.filter((row) => row.state === "flagged");
	const first = flagged[0]?.index ?? 0;
	const last = flagged[flagged.length - 1]?.index ?? 0;
	// A run covers one range, so untranslated chapters between the flagged ones go too.
	const between = rows.filter(
		(row) => row.state === "pending" && !row.needsNotes && row.index > first && row.index < last,
	).length;

	const onSearch = (value: string) => {
		setText(value);
		const q = value.trim();
		void navigate({
			search: (prev) => ({ ...prev, q: q === "" ? undefined : q }),
			replace: true,
		});
	};

	const hint = filterHint(filter);
	return (
		<div className="space-y-5">
			<header>
				<h1 className="font-serif text-3xl text-ink">Chapters</h1>
				<p className="mt-1 text-muted text-sm">{chaptersSummary(rows)}</p>
			</header>

			<div className="flex flex-wrap items-end justify-between gap-4">
				<nav aria-label="Show chapters" className="flex flex-wrap gap-1.5">
					{CHAPTER_FILTERS.map(({ id, label }) => {
						const current = id === filter;
						return (
							<Link
								key={id}
								from={Route.fullPath}
								to="."
								search={(prev) => ({ ...prev, filter: id === "all" ? undefined : id })}
								aria-current={current ? "page" : undefined}
								className={`inline-flex items-baseline gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors ${current ? "border-indigo/40 bg-indigo-soft text-indigo" : "border-rule bg-surface text-ink-soft hover:border-ink-soft hover:text-ink"}`}
							>
								{label}
								<span className={`tabular text-xs ${current ? "text-indigo" : "text-muted"}`}>
									{count(counts.get(id) ?? 0)}
								</span>
							</Link>
						);
					})}
				</nav>
				<label className="flex items-center gap-2 text-muted text-sm">
					Search
					<input
						type="search"
						value={text}
						onChange={(event) => onSearch(event.target.value)}
						placeholder="Number or title"
						className={`${INPUT_CLASS} w-48`}
					/>
				</label>
			</div>

			{(hint || (filter === "flagged" && flagged.length > 0)) && (
				<div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-md bg-sunk px-4 py-3 text-sm">
					{hint && <p className="max-w-prose text-ink-soft">{hint}</p>}
					{filter === "flagged" && flagged.length > 0 && (
						<div className="flex flex-wrap items-center gap-3">
							{busy && <span className="text-muted">{busy}</span>}
							<Button variant="primary" disabled={busy !== null} onClick={() => setRedo(true)}>
								{REDO_FLAGGED_LABEL}
							</Button>
						</div>
					)}
				</div>
			)}

			{shown.length === 0 ? (
				<p className="py-6 text-ink-soft">{noRowsText(filter, query)}</p>
			) : (
				<ChapterTable novel={novel} rows={shown} />
			)}

			{redo && (
				<StartDialog
					novel={novel}
					words={redoFlaggedWords(flagged.length, between)}
					request={retryRequest({ from: first, to: last }, "flagged")}
					onClose={() => setRedo(false)}
				/>
			)}
		</div>
	);
}

const COLUMNS = [
	{ label: "#", numeric: true },
	{ label: "Title" },
	{ label: "State" },
	{ label: "Cost", numeric: true },
	{ label: "Model" },
	{ label: "Notes" },
];

// The rows. Thousands of them re-render on every live refresh, so the links
// are plain anchors with one click handler for the table instead of a router
// Link each; a plain click still navigates in place.
function ChapterTable({ novel, rows }: { novel: string; rows: ChapterRow[] }) {
	const router = useRouter();
	const base = `/n/${encodeURIComponent(novel)}/chapters`;
	const onClick = (event: MouseEvent<HTMLElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
		const href = link?.getAttribute("href");
		if (!href?.startsWith(base)) return;
		event.preventDefault();
		void router.navigate({ href });
	};
	return (
		<div onClickCapture={onClick}>
			<Table columns={COLUMNS}>
				{rows.map((row) => (
					<tr key={row.index}>
						<td data-numeric className="w-16 text-muted">
							{count(row.index)}
						</td>
						<td className="max-w-md">
							<a
								href={`${base}/${row.index}`}
								className="block truncate text-ink hover:text-indigo hover:underline"
							>
								{titleOf(row)}
							</a>
						</td>
						<td className="whitespace-nowrap">
							<span className="inline-flex items-center gap-2 text-ink-soft">
								<span aria-hidden className={`size-2 rounded-full ${DOTS[row.state]}`} />
								{STATE_LABELS[row.state]}
							</span>
						</td>
						<td data-numeric className="whitespace-nowrap">
							{row.costUsd === null ? <span className="text-muted">–</span> : usd(row.costUsd)}
						</td>
						<td className="whitespace-nowrap text-ink-soft">
							{row.model ?? <span className="text-muted">–</span>}
						</td>
						<td className="text-muted">{rowNote(row)}</td>
					</tr>
				))}
			</Table>
		</div>
	);
}
