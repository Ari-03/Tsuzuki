// `/n/$novel/glossary`: what learn produced (DESIGN section 9, "Glossary").
// Four tabs: the glossary with search and filters, the style guide, the
// voices and the example passages. Every entry comes in one loader; searching
// and filtering happen in the browser, and the tab, search and filters are
// search params, so they survive a reload and can be linked. Glossary terms
// can be changed, added and (when the owner set them) deleted through the
// edit dialog (P16); the rest is read-only.

import { createFileRoute, getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useState } from "react";
import { getLearned } from "../../../api/novel.ts";
import { Badge } from "../../../components/badge.tsx";
import { Banner } from "../../../components/banner.tsx";
import { Button } from "../../../components/button.tsx";
import { Card } from "../../../components/card.tsx";
import { INPUT_CLASS } from "../../../components/field.tsx";
import { GlossaryEditDialog } from "../../../components/glossary-edit.tsx";
import { Markdown } from "../../../components/markdown.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { Prose } from "../../../components/prose.tsx";
import { Table } from "../../../components/table.tsx";
import { useInBrowser } from "../../../components/use-in-browser.ts";
import { count, lockText } from "../../../shared/words.ts";
import {
	aliasText,
	EMPTY_TAB_TEXT,
	exampleLabel,
	GLOSSARY_INTRO,
	GLOSSARY_TABS,
	type GlossaryTab,
	KIND_NAMES,
	NO_MATCH_TEXT,
	NOT_LEARNED_TEXT,
	ORIGIN_NAMES,
	SEARCH_PLACEHOLDER,
	STATUS_HINTS,
	STATUS_NAMES,
	seenText,
	shownText,
	staleBundleText,
	TAB_INTROS,
	TAB_NAMES,
} from "../../../shared/words-glossary.ts";
import { ADD_LABEL } from "../../../shared/words-glossary-edit.ts";
import { busyText } from "../../../shared/words-pipeline.ts";

type Learned = Awaited<ReturnType<typeof getLearned>>;
type Entry = Learned["glossary"][number];
type Kind = Entry["type"];
type Status = Entry["status"];
type Origin = Entry["origin"];

/** The glossary page's search params. Absent means "all" (and the glossary tab). */
type GlossarySearch = {
	tab?: GlossaryTab;
	q?: string;
	kind?: Kind;
	status?: Status;
	from?: Origin;
};

// True when `value` is one of `names`' keys.
const keyOf = <K extends string>(names: Record<K, string>, value: unknown): value is K =>
	typeof value === "string" && Object.hasOwn(names, value);

// True when `value` names a tab.
const isTab = (value: unknown): value is GlossaryTab => GLOSSARY_TABS.some((tab) => tab === value);

/** The glossary page. */
export const Route = createFileRoute("/n/$novel/glossary")({
	validateSearch: (search: Record<string, unknown>): GlossarySearch => ({
		...(isTab(search.tab) && search.tab !== "glossary" && { tab: search.tab }),
		...(typeof search.q === "string" && search.q.trim() !== "" && { q: search.q }),
		...(keyOf(KIND_NAMES, search.kind) && { kind: search.kind }),
		...(keyOf(STATUS_NAMES, search.status) && { status: search.status }),
		...(keyOf(ORIGIN_NAMES, search.from) && { from: search.from }),
	}),
	loader: ({ params }) => getLearned({ data: { novel: params.novel } }),
	component: GlossaryPage,
});

const layout = getRouteApi("/n/$novel");

/** How long the search box waits after the last key before it updates the address. */
const SEARCH_DELAY_MS = 250;

function GlossaryPage() {
	const learned = Route.useLoaderData();
	const { novel } = Route.useParams();
	const search = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const tab = search.tab ?? "glossary";
	const setSearch = (change: Partial<GlossarySearch>) =>
		void navigate({ search: (prev) => ({ ...prev, ...change }), replace: true });
	const { lock } = layout.useLoaderData();
	const { activity } = useNovelEvents();
	// The open dialog: the source of the term to change (an entry's id) and its version as
	// opened, or nulls for a new one. The entry itself is looked up in the released list on
	// every render, never kept; a version that moved on means Learn rebuilt it (U56).
	const [editing, setEditing] = useState<{ source: string | null; version: string | null } | null>(
		null,
	);
	const edited =
		editing?.source == null
			? null
			: (learned.glossary.find((entry) => entry.source === editing.source) ?? null);
	// A term that left the released list (hidden by a raise, deleted elsewhere) closes its dialog,
	// and with it the draft, which may quote the term (U39).
	const gone = editing !== null && editing.source !== null && edited === null;
	useEffect(() => {
		if (gone) setEditing(null);
	}, [gone]);
	const [notice, setNotice] = useState<string | null>(null);
	// Before the page is live a click on Edit would do nothing.
	const live = useInBrowser();
	// While the dialog saves, its own task is the activity; the dialog says that itself.
	const busy = busyText(editing === null ? activity : null, lockText(lock) !== null);
	const blocked = live ? busy : "";

	if (!learned.exists) {
		return (
			<Card title="Glossary">
				<p className="max-w-prose text-ink-soft leading-relaxed">{NOT_LEARNED_TEXT}</p>
				<p className="mt-4">
					<Link
						to="/n/$novel"
						params={{ novel }}
						className="text-indigo text-sm underline underline-offset-2"
					>
						Go to the pipeline
					</Link>
				</p>
			</Card>
		);
	}

	const sizes: Record<GlossaryTab, number | null> = {
		glossary: learned.glossary.length,
		style: null,
		voices: learned.voices.length,
		examples: learned.examples.length,
	};

	return (
		<div className="space-y-5">
			<header>
				<h2 className="font-serif text-3xl text-ink">Glossary</h2>
				<p className="mt-1.5 max-w-prose text-ink-soft leading-relaxed">{GLOSSARY_INTRO}</p>
			</header>
			{learned.reason !== null && <Banner tone="warn">{staleBundleText(learned.reason)}</Banner>}
			{notice !== null && (
				<Banner
					action={
						<Button variant="quiet" onClick={() => setNotice(null)}>
							Dismiss
						</Button>
					}
				>
					{notice}
				</Banner>
			)}
			<Tabs
				current={tab}
				sizes={sizes}
				onChange={(next) => setSearch({ tab: next === "glossary" ? undefined : next })}
			>
				{tab === "glossary" && (
					<GlossaryTable
						entries={learned.glossary}
						sourceLang={learned.sourceLang}
						search={search}
						onSearch={setSearch}
						blocked={blocked}
						onEdit={(entry) => {
							setNotice(null);
							setEditing({ source: entry?.source ?? null, version: entry?.version ?? null });
						}}
					/>
				)}
				{tab === "style" && <StyleGuide text={learned.styleGuide} />}
				{tab === "voices" && <Voices voices={learned.voices} sourceLang={learned.sourceLang} />}
				{tab === "examples" && (
					<Examples examples={learned.examples} sourceLang={learned.sourceLang} />
				)}
			</Tabs>
			{editing !== null && !gone && (
				<GlossaryEditDialog
					key={`${editing.source ?? ""}:${edited?.version ?? ""}`}
					novel={novel}
					entry={edited}
					changed={edited !== null && edited.version !== editing.version}
					sourceLang={learned.sourceLang}
					busy={busyText(activity?.kind === "run" ? activity : null, lockText(lock) !== null)}
					onClose={() => setEditing(null)}
					onDone={(message) => {
						setEditing(null);
						setNotice(message);
					}}
				/>
			)}
		</div>
	);
}

// The tab strip and the panel under it. Arrow keys move between tabs, as the ARIA tabs pattern says.
function Tabs({
	current,
	sizes,
	onChange,
	children,
}: {
	current: GlossaryTab;
	sizes: Record<GlossaryTab, number | null>;
	onChange: (tab: GlossaryTab) => void;
	children: ReactNode;
}) {
	const id = useId();
	const move = (from: GlossaryTab, step: number) => {
		const at = GLOSSARY_TABS.indexOf(from);
		const next = GLOSSARY_TABS[(at + step + GLOSSARY_TABS.length) % GLOSSARY_TABS.length];
		if (next === undefined) return;
		onChange(next);
		document.getElementById(`${id}-${next}`)?.focus();
	};
	return (
		<div>
			<div
				role="tablist"
				aria-label="What was learned"
				className="flex flex-wrap gap-1 border-rule border-b"
			>
				{GLOSSARY_TABS.map((tab) => {
					const selected = tab === current;
					const size = sizes[tab];
					return (
						<button
							key={tab}
							id={`${id}-${tab}`}
							type="button"
							role="tab"
							aria-selected={selected}
							aria-controls={`${id}-panel`}
							tabIndex={selected ? 0 : -1}
							onClick={() => onChange(tab)}
							onKeyDown={(event) => {
								if (event.key === "ArrowRight") move(tab, 1);
								if (event.key === "ArrowLeft") move(tab, -1);
							}}
							className={`-mb-px border-b-2 px-3 py-2 text-sm transition-colors ${selected ? "border-indigo font-medium text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
						>
							{TAB_NAMES[tab]}
							{size !== null && (
								<span className="tabular ml-1.5 text-muted text-xs">{count(size)}</span>
							)}
						</button>
					);
				})}
			</div>
			<div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${current}`} className="pt-5">
				{children}
			</div>
		</div>
	);
}

// Case-folded text for matching: "Wang Ming" and "wang ming" are the same, and so are full- and half-width forms.
const fold = (text: string) => text.normalize("NFKC").toLowerCase();

// True when the entry's source, rendering or any other form contains `query`.
function matches(entry: Entry, query: string): boolean {
	return [entry.source, entry.rendering, ...entry.aliases, ...entry.acceptedRenderings].some(
		(text) => fold(text).includes(query),
	);
}

function GlossaryTable({
	entries,
	sourceLang,
	search,
	onSearch,
	blocked,
	onEdit,
}: {
	entries: Entry[];
	sourceLang: string;
	search: GlossarySearch;
	onSearch: (change: Partial<GlossarySearch>) => void;
	/** Why terms cannot be changed now; "" before the page is live; null when they can. */
	blocked: string | null;
	/** Opens the edit dialog for an entry, or for a new term with null. */
	onEdit: (entry: Entry | null) => void;
}) {
	// The box answers every key at once; the address follows after a short pause.
	const [text, setText] = useState(search.q ?? "");
	useEffect(() => {
		if (text === (search.q ?? "")) return;
		const timer = setTimeout(
			() => onSearch({ q: text.trim() === "" ? undefined : text }),
			SEARCH_DELAY_MS,
		);
		return () => clearTimeout(timer);
	}, [text, search.q, onSearch]);

	const query = fold(text.trim());
	const shown = entries
		.filter(
			(entry) =>
				(search.kind === undefined || entry.type === search.kind) &&
				(search.status === undefined || entry.status === search.status) &&
				(search.from === undefined || entry.origin === search.from) &&
				(query === "" || matches(entry, query)),
		)
		.sort((a, b) => b.chapterCount - a.chapterCount || a.firstSeen - b.firstSeen);
	const byStatus = (status: Status) => entries.filter((entry) => entry.status === status).length;
	const kinds = Object.entries(KIND_NAMES).filter(([kind]) =>
		entries.some((entry) => entry.type === kind),
	);
	const origins = Object.entries(ORIGIN_NAMES).filter(([origin]) =>
		entries.some((entry) => entry.origin === origin),
	);

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-end gap-x-4 gap-y-3 text-sm">
				<label className="block">
					<span className="mb-1 block text-muted text-xs">Search</span>
					<input
						type="search"
						value={text}
						onChange={(event) => setText(event.target.value)}
						placeholder={SEARCH_PLACEHOLDER}
						className={`${INPUT_CLASS} w-60`}
					/>
				</label>
				<label className="block">
					<span className="mb-1 block text-muted text-xs">Kind</span>
					<select
						value={search.kind ?? ""}
						onChange={(event) => {
							const kind = event.target.value;
							onSearch({ kind: keyOf(KIND_NAMES, kind) ? kind : undefined });
						}}
						className={`${INPUT_CLASS} h-[2.125rem] py-0 pr-8`}
					>
						<option value="">All kinds</option>
						{kinds.map(([kind, name]) => (
							<option key={kind} value={kind}>
								{name}
							</option>
						))}
					</select>
				</label>
				<fieldset>
					{/* A legend lays out unlike the other labels, so it is for screen readers only. */}
					<legend className="sr-only">Status</legend>
					<span aria-hidden className="mb-1 block text-muted text-xs">
						Status
					</span>
					<div className="flex gap-1">
						<Chip
							pressed={search.status === undefined}
							onClick={() => onSearch({ status: undefined })}
						>
							All
						</Chip>
						{(["locked", "provisional"] as const).map((status) => (
							<Chip
								key={status}
								pressed={search.status === status}
								title={STATUS_HINTS[status]}
								onClick={() => onSearch({ status: search.status === status ? undefined : status })}
							>
								{STATUS_NAMES[status]}
								<span className="tabular ml-1.5 opacity-70">{count(byStatus(status))}</span>
							</Chip>
						))}
					</div>
				</fieldset>
				<label className="block">
					<span className="mb-1 block text-muted text-xs">From</span>
					<select
						value={search.from ?? ""}
						onChange={(event) => {
							const from = event.target.value;
							onSearch({ from: keyOf(ORIGIN_NAMES, from) ? from : undefined });
						}}
						className={`${INPUT_CLASS} h-[2.125rem] py-0 pr-8`}
					>
						<option value="">Anywhere</option>
						{origins.map(([origin, name]) => (
							<option key={origin} value={origin}>
								{name}
							</option>
						))}
					</select>
				</label>
			</div>

			<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
				<p className="text-muted text-sm" aria-live="polite">
					{shownText(shown.length, entries.length)}
				</p>
				<div className="flex items-center gap-3">
					{blocked && <span className="text-muted text-sm">{blocked}</span>}
					<Button onClick={() => onEdit(null)} disabled={blocked !== null}>
						{ADD_LABEL}…
					</Button>
				</div>
			</div>

			{shown.length === 0 ? (
				<p className="rounded-md bg-sunk px-4 py-6 text-center text-ink-soft text-sm">
					{NO_MATCH_TEXT}
				</p>
			) : (
				<Table
					columns={[
						{ label: "Source" },
						{ label: "Rendering" },
						{ label: "Kind" },
						{ label: "Status" },
						{ label: "From" },
						{ label: "Seen in", numeric: true },
						{ label: "Also accepted" },
						{ label: "" },
					]}
				>
					{shown.map((entry) => (
						<tr key={entry.source} className="align-top">
							<td>
								<span lang={sourceLang} className="whitespace-nowrap text-base text-ink">
									{entry.source}
								</span>
								{entry.reading && (
									<span lang={sourceLang} className="ml-2 text-muted text-xs">
										{entry.reading}
									</span>
								)}
								{entry.aliases.length > 0 && (
									<span lang={sourceLang} className="mt-0.5 block text-muted text-xs">
										{aliasText(entry.aliases)}
									</span>
								)}
							</td>
							<td>
								<span className="font-serif text-base text-ink">{entry.rendering}</span>
								{entry.note && (
									<span className="mt-0.5 block max-w-xs text-muted text-xs">{entry.note}</span>
								)}
							</td>
							<td className="text-ink-soft">{KIND_NAMES[entry.type]}</td>
							<td>
								<span title={STATUS_HINTS[entry.status]}>
									<Badge tone={entry.status === "locked" ? "accent" : "neutral"}>
										{STATUS_NAMES[entry.status]}
									</Badge>
								</span>
							</td>
							<td className="text-ink-soft">{ORIGIN_NAMES[entry.origin]}</td>
							<td data-numeric className="whitespace-nowrap text-ink-soft">
								{entry.chapterCount === 0 ? "–" : seenText(entry.chapterCount)}
							</td>
							<td className="text-ink-soft">
								{entry.acceptedRenderings.length > 0 ? entry.acceptedRenderings.join(", ") : "–"}
							</td>
							<td className="w-px text-right">
								<Button
									variant="quiet"
									className="-my-1 px-2.5 py-1"
									aria-label={`Edit ${entry.source}`}
									title={blocked ?? undefined}
									disabled={blocked !== null}
									onClick={() => onEdit(entry)}
								>
									Edit
								</Button>
							</td>
						</tr>
					))}
				</Table>
			)}
		</div>
	);
}

// A toggle in a row of filters.
function Chip({
	pressed,
	onClick,
	title,
	children,
}: {
	pressed: boolean;
	onClick: () => void;
	title?: string;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-pressed={pressed}
			title={title}
			onClick={onClick}
			className={`h-[2.125rem] rounded-full border px-3 text-sm transition-colors ${pressed ? "border-indigo bg-indigo-soft text-indigo" : "border-rule bg-surface text-ink-soft hover:border-ink-soft hover:text-ink"}`}
		>
			{children}
		</button>
	);
}

function TabIntro({ children }: { children: string }) {
	return <p className="mb-5 max-w-prose text-ink-soft text-sm leading-relaxed">{children}</p>;
}

function Empty({ children }: { children: string }) {
	return (
		<p className="rounded-md bg-sunk px-4 py-6 text-center text-ink-soft text-sm">{children}</p>
	);
}

function StyleGuide({ text }: { text: string }) {
	return (
		<>
			<TabIntro>{TAB_INTROS.style}</TabIntro>
			{text.trim() === "" ? (
				<Empty>{EMPTY_TAB_TEXT.style}</Empty>
			) : (
				<article className="max-w-prose rounded-lg border border-rule bg-surface px-7 py-6">
					<Markdown text={text} />
				</article>
			)}
		</>
	);
}

function Voices({ voices, sourceLang }: { voices: Learned["voices"]; sourceLang: string }) {
	return (
		<>
			<TabIntro>{TAB_INTROS.voices}</TabIntro>
			{voices.length === 0 ? (
				<Empty>{EMPTY_TAB_TEXT.voices}</Empty>
			) : (
				<ul className="grid gap-4 lg:grid-cols-2">
					{voices.map((voice) => (
						<li key={voice.source} className="rounded-lg border border-rule bg-surface p-5">
							<h3 className="flex flex-wrap items-baseline gap-x-3">
								<span className="font-serif text-ink text-lg">{voice.name}</span>
								<span lang={sourceLang} className="text-muted">
									{voice.source}
								</span>
							</h3>
							<Prose text={voice.voice} lang="en" className="mt-2 text-base" />
						</li>
					))}
				</ul>
			)}
		</>
	);
}

function Examples({ examples, sourceLang }: { examples: Learned["examples"]; sourceLang: string }) {
	return (
		<>
			<TabIntro>{TAB_INTROS.examples}</TabIntro>
			{examples.length === 0 ? (
				<Empty>{EMPTY_TAB_TEXT.examples}</Empty>
			) : (
				<ol className="space-y-5">
					{examples.map((example) => (
						<li
							key={`${example.rawIndex}:${example.source.slice(0, 32)}`}
							className="rounded-lg border border-rule bg-surface p-5"
						>
							<h3 className="mb-3 text-muted text-xs">{exampleLabel(example.rawIndex)}</h3>
							<div className="grid gap-6 md:grid-cols-2">
								<Prose text={example.source} lang={sourceLang} className="text-base" />
								<Prose text={example.translation} lang="en" className="text-base" />
							</div>
						</li>
					))}
				</ol>
			)}
		</>
	);
}
