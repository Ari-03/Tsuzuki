// `/n/$novel/chapters/$index`: the reader. Raw text, machine translation and
// fan translation side by side, with what the checks found, who declined the
// chapter, or, for a blocked chapter, only the explanation and no text at all.
// `?purpose=eval` shows the eval translation of a held-out chapter; `&run=<id>`
// shows what that eval run saved instead of the latest one. Paging and the
// translation tabs keep both, so the owner stays on the eval run they opened.

import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { getChapter } from "../../../../api/chapters.ts";
import { Badge, type BadgeTone } from "../../../../components/badge.tsx";
import { Button } from "../../../../components/button.tsx";
import {
	Findings,
	Notice,
	type ReaderChapter,
	ReaderColumns,
	retryRequest,
	StartDialog,
	useBusy,
} from "../../../../components/reader.tsx";
import {
	blockedText,
	flaggedText,
	problemText,
	refusedText,
	sendToLabel,
} from "../../../../shared/words.ts";
import {
	chapterHeading,
	HOLDOUT_TEXT,
	madeByText,
	providerSaidText,
	REDO_ONE_LABEL,
	redoOneWords,
	STATE_LABELS,
	sendToWords,
	staleChapterText,
	WARNINGS_HEADING,
} from "../../../../shared/words-chapters.ts";

/**
 * The reader of one raw chapter. `run` is kept on the Translation tab too, so
 * going back to the eval translation returns to the same eval run; it only
 * reaches the server with `purpose=eval`.
 */
export const Route = createFileRoute("/n/$novel/chapters/$index")({
	validateSearch: (search: Record<string, unknown>): { purpose?: "eval"; run?: number } => {
		const run = Number(search.run);
		return {
			...(search.purpose === "eval" && { purpose: "eval" }),
			...(Number.isSafeInteger(run) && run > 0 && { run }),
		};
	},
	loaderDeps: ({ search }) => ({
		purpose: search.purpose ?? ("translate" as const),
		run: search.purpose === "eval" ? search.run : undefined,
	}),
	// A path that is not a whole number asks for chapter 0, which the server answers with its sentence.
	loader: ({ params, deps }) => {
		const index = Number(params.index);
		return getChapter({
			data: {
				novel: params.novel,
				index: Number.isInteger(index) ? index : 0,
				purpose: deps.purpose,
				...(deps.run !== undefined && { run: deps.run }),
			},
		});
	},
	component: ReaderPage,
	errorComponent: ReaderError,
});

const STATE_TONES: Record<ReaderChapter["state"], BadgeTone> = {
	fan: "accent",
	done: "good",
	flagged: "warn",
	refused: "declined",
	blocked: "danger",
	pending: "neutral",
	stale: "warn",
};

function ReaderPage() {
	const { novel } = Route.useParams();
	const { chapter, sendTo } = Route.useLoaderData();
	const navigate = Route.useNavigate();
	const busy = useBusy();
	const [dialog, setDialog] = useState<"redo" | "send" | null>(null);
	const { index, previous, next } = chapter;
	const machine = chapter.state === "blocked" ? null : chapter.machine;
	const target = sendTo[0] ?? null;

	// ← and → page through the chapters, unless the owner is typing somewhere.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			const typing =
				event.target instanceof HTMLElement &&
				event.target.closest("input, textarea, select, dialog");
			if (typing) return;
			const to = event.key === "ArrowLeft" ? previous : event.key === "ArrowRight" ? next : null;
			if (to === null) return;
			event.preventDefault();
			// The search goes along: an eval run's reader pages through that run (U34).
			void navigate({
				to: "/n/$novel/chapters/$index",
				params: { novel, index: String(to) },
				search: (prev) => prev,
			});
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [navigate, novel, previous, next]);

	return (
		<article aria-label={chapterHeading(index)} className="space-y-6">
			<header className="space-y-4">
				<div className="flex items-center justify-between gap-4 text-sm">
					<Link to="/n/$novel/chapters" params={{ novel }} className="text-muted hover:text-indigo">
						All chapters
					</Link>
					<Pager novel={novel} previous={previous} next={next} />
				</div>
				<div>
					<h1 className="font-serif text-3xl text-ink">{chapterHeading(index)}</h1>
					{chapter.state !== "blocked" && (
						<p lang={chapter.lang} className="mt-1 font-serif text-ink-soft text-lg">
							{chapter.raw.title}
						</p>
					)}
					<p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted text-sm">
						<Badge tone={STATE_TONES[chapter.state]}>{STATE_LABELS[chapter.state]}</Badge>
						{machine && <span className="tabular">{madeByText(machine)}</span>}
					</p>
				</div>
				{chapter.holdout && (
					<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
						<nav
							aria-label="Which translation"
							className="flex rounded-md border border-rule p-0.5 text-sm"
						>
							{(["translate", "eval"] as const).map((purpose) => (
								<Link
									key={purpose}
									to="/n/$novel/chapters/$index"
									params={{ novel, index: String(index) }}
									search={(prev) => ({
										...prev,
										purpose: purpose === "eval" ? purpose : undefined,
									})}
									aria-current={chapter.purpose === purpose ? "page" : undefined}
									className={`rounded px-3 py-1 ${chapter.purpose === purpose ? "bg-indigo-soft text-indigo" : "text-ink-soft hover:text-ink"}`}
								>
									{purpose === "eval" ? "Eval translation" : "Translation"}
								</Link>
							))}
						</nav>
						<p className="max-w-prose text-muted text-sm">{HOLDOUT_TEXT}</p>
					</div>
				)}
			</header>

			{chapter.state === "blocked" ? (
				// The hard rule: an explanation in place of every column, no text and no button.
				<Notice
					tone="danger"
					label="Why this chapter is not translated"
					title={blockedText(chapter.reason).title}
				>
					<p>{blockedText(chapter.reason).body}</p>
				</Notice>
			) : (
				<>
					{chapter.state === "flagged" && (
						<Notice
							tone="warn"
							label="What the checks found"
							title={flaggedText(chapter.machine.problems.length)}
							action={
								chapter.purpose === "translate" && (
									<RetryButton busy={busy} onClick={() => setDialog("redo")}>
										{REDO_ONE_LABEL}
									</RetryButton>
								)
							}
						>
							<Findings items={chapter.machine.problems} />
							{chapter.machine.warnings.length > 0 && <Warnings items={chapter.machine.warnings} />}
						</Notice>
					)}
					{chapter.state === "done" && chapter.machine.warnings.length > 0 && (
						<Warnings items={chapter.machine.warnings} />
					)}
					{chapter.state === "stale" && (
						<Notice
							tone="quiet"
							label="Why this translation is not shown"
							title={staleChapterText.title}
						>
							<p>{staleChapterText.body}</p>
						</Notice>
					)}
					{chapter.state === "refused" && (
						<Notice
							tone="declined"
							label="Why this chapter is not translated"
							title={refusedText({ refusedBy: chapter.refusedBy, sendTo }).title}
							action={
								target !== null && (
									<RetryButton busy={busy} onClick={() => setDialog("send")}>
										{sendToLabel(target)}
									</RetryButton>
								)
							}
						>
							<p>{refusedText({ refusedBy: chapter.refusedBy, sendTo }).body}</p>
							{chapter.detail && (
								<p className="text-muted text-sm">{providerSaidText(chapter.detail)}</p>
							)}
						</Notice>
					)}
					<ReaderColumns chapter={chapter} />
				</>
			)}

			<footer className="flex justify-end border-rule border-t pt-4 text-sm">
				<Pager novel={novel} previous={previous} next={next} />
			</footer>

			{dialog === "redo" && (
				<StartDialog
					novel={novel}
					words={redoOneWords(index)}
					request={retryRequest({ from: index, to: index }, "flagged")}
					onClose={() => setDialog(null)}
				/>
			)}
			{dialog === "send" && target !== null && (
				<StartDialog
					novel={novel}
					words={sendToWords(index, target)}
					request={retryRequest({ from: index, to: index }, "refused")}
					onClose={() => setDialog(null)}
				/>
			)}
		</article>
	);
}

// The previous and next chapter, as links that keep the search (`purpose`, `run`).
function Pager({
	novel,
	previous,
	next,
}: {
	novel: string;
	previous: number | null;
	next: number | null;
}) {
	return (
		<nav aria-label="Chapters" className="flex gap-5">
			{previous !== null && (
				<Link
					to="/n/$novel/chapters/$index"
					params={{ novel, index: String(previous) }}
					search={(prev) => prev}
					rel="prev"
					className="text-ink-soft hover:text-indigo"
				>
					← {chapterHeading(previous)}
				</Link>
			)}
			{next !== null && (
				<Link
					to="/n/$novel/chapters/$index"
					params={{ novel, index: String(next) }}
					search={(prev) => prev}
					rel="next"
					className="text-ink-soft hover:text-indigo"
				>
					{chapterHeading(next)} →
				</Link>
			)}
		</nav>
	);
}

// A button that starts a paid run, off with the reason while the novel is busy.
function RetryButton({
	busy,
	onClick,
	children,
}: {
	busy: string | null;
	onClick: () => void;
	children: string;
}) {
	return (
		<div className="flex flex-wrap items-center gap-3">
			<Button variant="primary" disabled={busy !== null} onClick={onClick}>
				{children}
			</Button>
			{busy && <span className="text-muted text-sm">{busy}</span>}
		</div>
	);
}

function Warnings({ items }: { items: string[] }) {
	return (
		<div className="space-y-1">
			<h3 className="text-muted text-sm">{WARNINGS_HEADING}</h3>
			<Findings items={items} muted />
		</div>
	);
}

function ReaderError({ error }: { error: unknown }) {
	const { novel } = Route.useParams();
	return (
		<div className="space-y-3 py-6">
			<p className="max-w-prose text-ink leading-relaxed">{problemText(error)}</p>
			<Link to="/n/$novel/chapters" params={{ novel }} className="text-indigo underline">
				Go to the chapter list
			</Link>
		</div>
	);
}
