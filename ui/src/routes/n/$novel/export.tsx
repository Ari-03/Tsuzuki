// `/n/$novel/export`: build the EPUB and take it away (DESIGN section 9,
// "Export"). A build is a task under the novel's lock, as `tsuzuki export`
// is, so it waits while a run, another change or a terminal command holds the
// novel. The "fan-translated chapters first" choice is saved by the build
// that uses it; the file's facts, its path and the download follow, then the
// folder of Markdown chapter files the same builds write.

import { createFileRoute, getRouteApi, useRouter } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { getExport } from "../../../api/novel.ts";
import { buildEpub } from "../../../api/tasks.ts";
import { Button } from "../../../components/button.tsx";
import { Card } from "../../../components/card.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { lockText, problemText } from "../../../shared/words.ts";
import {
	buildWaitsText,
	builtNote,
	builtText,
	COPIED,
	COPY_FAILED,
	contentLines,
	epubInvalidText,
	fileSize,
	MARKDOWN_TITLE,
	markdownText,
	NO_EPUB_YET,
	NOTHING_TO_BUILD,
	PATH_HINT,
	STALE_EPUB,
	WITH_HUMAN_HINT,
} from "../../../shared/words-export.ts";

const layout = getRouteApi("/n/$novel");

/** The export page. Its loader is the EPUB's facts and the chapter counts. */
export const Route = createFileRoute("/n/$novel/export")({
	loader: ({ params }) => getExport({ data: { novel: params.novel } }),
	component: ExportPage,
});

type ExportData = Awaited<ReturnType<typeof getExport>>;
type Epub = NonNullable<ExportData["epub"]>;

// The browser's clock, updated each half minute; null on the server and the
// first render, so both render the same text.
function useNow(): number | null {
	const [now, setNow] = useState<number | null>(null);
	useEffect(() => {
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

function ExportPage() {
	const { novel } = Route.useParams();
	const view = Route.useLoaderData();
	const { summary, lock } = layout.useLoaderData();
	const { activity } = useNovelEvents();
	const router = useRouter();
	const choiceId = useId();
	const now = useNow();

	const [withHuman, setWithHuman] = useState(view.withHuman);
	const [building, setBuilding] = useState(false);
	const [note, setNote] = useState<{ tone: "good" | "bad"; text: string } | null>(null);

	// A build takes the novel's lock. While this window's run or change holds it, Build waits
	// and says why; a terminal command holding it is named by the layout's banner.
	const blocked =
		activity !== null && !building
			? buildWaitsText(activity.kind === "run")
			: lockText(lock) !== null
				? buildWaitsText(false)
				: null;
	// `now` is set once the page is live; a click before that would do nothing.
	const canBuild = now !== null && view.buildable && blocked === null && !building;

	const build = async () => {
		setBuilding(true);
		setNote(null);
		try {
			const { chapters } = await buildEpub({ data: { novel, withHuman } });
			setNote({ tone: "good", text: builtNote(chapters) });
			await router.invalidate();
		} catch (error) {
			setNote({ tone: "bad", text: problemText(error) });
		} finally {
			setBuilding(false);
		}
	};

	const title = summary.error === null ? summary.title : novel;
	return (
		<div className="space-y-6">
			<Card title="Export">
				<div className="space-y-5">
					<div className="flex items-start gap-3">
						<input
							id={choiceId}
							type="checkbox"
							checked={withHuman}
							onChange={(event) => setWithHuman(event.target.checked)}
							aria-describedby={`${choiceId}-hint`}
							className="mt-1 size-4 accent-indigo"
						/>
						<div className="max-w-prose">
							<label htmlFor={choiceId} className="font-medium text-ink">
								Put the fan-translated chapters first
							</label>
							<p id={`${choiceId}-hint`} className="mt-1 text-muted text-sm leading-relaxed">
								{WITH_HUMAN_HINT}
							</p>
						</div>
					</div>

					<div className="flex flex-wrap items-center gap-4 border-rule border-t pt-4">
						<Button variant="primary" disabled={!canBuild} onClick={() => void build()}>
							{building ? "Building the EPUB…" : "Build the EPUB"}
						</Button>
						<p role="status" className="text-sm">
							{!view.buildable ? (
								<span className="text-muted">{NOTHING_TO_BUILD}</span>
							) : blocked !== null ? (
								<span className="text-ochre">{blocked}</span>
							) : note ? (
								<span className={note.tone === "good" ? "text-moss" : "text-brick"}>
									{note.text}
								</span>
							) : null}
						</p>
					</div>
				</div>
			</Card>

			{view.epub === null ? (
				<p className="max-w-prose px-1 text-ink-soft leading-relaxed">{NO_EPUB_YET}</p>
			) : (
				<BookPlate
					novel={novel}
					title={title}
					now={now}
					epub={view.epub}
					currency={view.currency ?? "current"}
					lines={
						view.contents === null
							? []
							: contentLines(view.contents.counts, view.contents.withHuman)
					}
				/>
			)}

			<section
				aria-label={MARKDOWN_TITLE}
				className="space-y-3 rounded-lg border border-rule bg-surface p-6"
			>
				<h2 className="font-serif text-ink text-xl">{MARKDOWN_TITLE}</h2>
				<p className="tabular max-w-prose text-ink-soft text-sm leading-relaxed">
					{markdownText(view.markdown.files)}
				</p>
				<CopyPath path={view.markdown.path} />
				<p className="break-all text-ink-soft text-sm">{view.markdown.path}</p>
			</section>
		</div>
	);
}

// The built book as an object: a spine down the left edge, the title in the
// reading face, the file's facts, what is inside, and the ways to take it away.
function BookPlate({
	novel,
	title,
	now,
	epub,
	currency,
	lines,
}: {
	novel: string;
	title: string;
	now: number | null;
	epub: Epub;
	currency: NonNullable<ExportData["currency"]>;
	lines: ReturnType<typeof contentLines>;
}) {
	return (
		<section
			aria-label="The EPUB"
			className="grid overflow-hidden rounded-lg border border-rule bg-surface sm:grid-cols-[3.25rem_minmax(0,1fr)]"
		>
			<div
				aria-hidden
				className="hidden bg-indigo sm:flex sm:items-center sm:justify-center sm:py-6"
			>
				<span className="font-serif text-on-indigo text-sm tracking-wide [writing-mode:vertical-rl]">
					{title}
				</span>
			</div>
			<div className="space-y-6 p-6">
				<header>
					<h2 className="font-serif text-2xl text-ink leading-snug">{title}</h2>
					<p className="mt-1 text-ink-soft text-sm">
						<span className="break-all">{epub.name}</span>, {fileSize(epub.bytes)}
						<span className="tabular">{now !== null && `, ${builtText(epub.builtAt, now)}`}</span>
					</p>
					{currency !== "current" && (
						<p className="mt-2 text-ochre text-sm">
							{currency === "invalid" ? epubInvalidText : STALE_EPUB}
						</p>
					)}
				</header>

				{lines.length > 0 && (
					<dl className="max-w-md divide-y divide-rule border-rule border-y text-sm">
						{lines.map((line) => (
							<div key={line.label} className="flex items-baseline justify-between gap-6 py-2">
								<dt className="text-ink-soft">{line.label}</dt>
								<dd className="tabular text-ink">{line.value}</dd>
							</div>
						))}
					</dl>
				)}

				<div className="space-y-3">
					<div className="flex flex-wrap gap-2">
						{/* An invalid file is not served; the route refuses it too. */}
						{currency !== "invalid" && (
							<a
								href={`/api/novels/${encodeURIComponent(novel)}/epub`}
								download={epub.name}
								className="inline-flex items-center justify-center rounded-md border border-indigo bg-indigo px-3.5 py-1.5 font-medium text-on-indigo text-sm hover:opacity-90"
							>
								Download
							</a>
						)}
						<CopyPath path={epub.path} />
					</div>
					<p className="break-all text-ink-soft text-sm">{epub.path}</p>
					<p className="text-muted text-xs">{PATH_HINT}</p>
				</div>
			</div>
		</section>
	);
}

// Copies a path; says whether it worked, then forgets after a few seconds.
function CopyPath({ path }: { path: string }) {
	const [said, setSaid] = useState<string | null>(null);
	useEffect(() => {
		if (said === null) return;
		const timer = setTimeout(() => setSaid(null), 3000);
		return () => clearTimeout(timer);
	}, [said]);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(path);
			setSaid(COPIED);
		} catch {
			setSaid(COPY_FAILED);
		}
	};
	return (
		<span className="inline-flex items-center gap-3">
			<Button onClick={() => void copy()}>Copy path</Button>
			<span role="status" className="text-muted text-sm">
				{said}
			</span>
		</span>
	);
}
