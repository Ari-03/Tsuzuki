// `/n/$novel/import`: the import page (DESIGN sections 8 and 9). Two drop
// zones, raw and fan translation, upload to the import route, which saves the
// files inside the novel folder and imports them under the novel's lock. The
// receipt keeps chapter numbers only; their titles are looked up as they may
// be shown now, again whenever the novel's revision moves (U39).

import { createFileRoute, getRouteApi, Link, useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import type { Side } from "../../../../../src/core/types.ts";
import { getImportTitles } from "../../../api/novel.ts";
import { Button } from "../../../components/button.tsx";
import { Card } from "../../../components/card.tsx";
import { DropZone } from "../../../components/drop-zone.tsx";
import { Field, INPUT_CLASS } from "../../../components/field.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { decodeImportReply, type ImportedSide } from "../../../shared/imports.ts";
import { lockText } from "../../../shared/words.ts";
import {
	DEFAULT_MIN_CHARS,
	importBlockedText,
	importedText,
	importResultText,
	MIN_CHARS_HINT,
	nextAfterImport,
	parseMinChars,
	REIMPORT_NOTE,
	SIDE_TITLES,
	skippedText,
} from "../../../shared/words-import.ts";

const layout = getRouteApi("/n/$novel");

/** The import page. Its data is the layout's: the chapter counts and who holds the novel. */
export const Route = createFileRoute("/n/$novel/import")({
	component: ImportPage,
});

const SIDES = ["raw", "human"] as const satisfies readonly Side[];

const isEpub = (file: File) => file.name.toLowerCase().endsWith(".epub");

// Sends the chosen files to the upload route. A network failure becomes a sentence, never a throw.
async function upload(novel: string, chosen: Record<Side, File[]>, minChars: number | null) {
	const form = new FormData();
	for (const side of SIDES) for (const file of chosen[side]) form.append(side, file);
	if (minChars !== null) form.append("minChars", String(minChars));
	try {
		const response = await fetch(`/api/novels/${encodeURIComponent(novel)}/import`, {
			method: "POST",
			body: form,
		});
		return decodeImportReply(await response.json());
	} catch {
		return decodeImportReply(null);
	}
}

type Titles = Awaited<ReturnType<typeof getImportTitles>>;

/**
 * The titles of the receipt's first and last chapters as they may be shown at
 * `revision`, or null until that answer is in. A title from an older revision
 * is never returned, so one withdrawn since (a chapter blocked by a terminal
 * command, say) leaves the page as soon as the layout sees the new revision.
 */
function useReceiptTitles(novel: string, sides: ImportedSide[] | null, revision: string) {
	const chapters = useMemo(
		() =>
			(sides ?? []).flatMap(({ side, first, last }) =>
				[...new Set([first, last])].flatMap((index) => (index === null ? [] : [{ side, index }])),
			),
		[sides],
	);
	const [answer, setAnswer] = useState<{
		chapters: typeof chapters;
		revision: string;
		titles: Titles;
	} | null>(null);
	useEffect(() => {
		if (chapters.length === 0) return;
		let live = true;
		getImportTitles({ data: { novel, chapters } })
			.then((titles) => {
				if (live) setAnswer({ chapters, revision, titles });
			})
			.catch(() => {
				// The receipt then gives the counts alone; the next revision asks again.
			});
		return () => {
			live = false;
		};
	}, [novel, chapters, revision]);
	return answer?.chapters === chapters && answer.revision === revision ? answer.titles : null;
}

function ImportPage() {
	const { novel } = Route.useParams();
	const { summary, lock, revision } = layout.useLoaderData();
	const { activity } = useNovelEvents();
	const router = useRouter();
	const [chosen, setChosen] = useState<Record<Side, File[]>>({ raw: [], human: [] });
	const [minChars, setMinChars] = useState("");
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<ImportedSide[] | null>(null);
	const titles = useReceiptTitles(novel, result, revision);
	const titleOf = (side: Side) =>
		titles &&
		((index: number) => titles.find((t) => t.side === side && t.index === index)?.title ?? null);

	const chapters = summary.error === null ? summary.chapters : null;
	const epubChosen = SIDES.some((side) => chosen[side].some(isEpub));
	const blocked = importBlockedText({
		chosen: chosen.raw.length + chosen.human.length,
		busy: activity !== null && !sending,
		busyElsewhere: lockText(lock) !== null,
	});

	async function submit() {
		const min = epubChosen ? parseMinChars(minChars) : { minChars: null };
		if ("error" in min) {
			setError(min.error);
			return;
		}
		setSending(true);
		setError(null);
		setResult(null);
		const reply = await upload(novel, chosen, min.minChars);
		setSending(false);
		if (!reply.ok) {
			setError(reply.error);
			return;
		}
		setResult(reply.sides);
		setChosen({ raw: [], human: [] });
		await router.invalidate();
	}

	return (
		<div className="space-y-6">
			<Card title="Import">
				<p className="mb-5 max-w-prose text-ink-soft text-sm leading-relaxed">
					Give Tsuzuki the book in its original language and the fan translation as far as it goes.
					Each side can be one .epub file or a folder of chapter files, one chapter per file.
				</p>
				<div className="grid gap-6 md:grid-cols-2">
					{SIDES.map((side) => (
						<DropZone
							key={side}
							title={SIDE_TITLES[side]}
							files={chosen[side]}
							disabled={sending}
							onChange={(files) => {
								setChosen((current) => ({ ...current, [side]: files }));
								setError(null);
							}}
							footer={chapters ? importedText(side, chapters[side]) : undefined}
						/>
					))}
				</div>

				<div className="mt-6 flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-rule border-t pt-5">
					{epubChosen ? (
						<Field label="Skip EPUB parts shorter than" hint={MIN_CHARS_HINT} className="max-w-md">
							{(props) => (
								<div className="flex items-center gap-2">
									<input
										{...props}
										inputMode="numeric"
										className={`${INPUT_CLASS} tabular w-28`}
										placeholder={String(DEFAULT_MIN_CHARS)}
										value={minChars}
										disabled={sending}
										onChange={(event) => setMinChars(event.target.value)}
									/>
									<span className="text-ink-soft text-sm">characters</span>
								</div>
							)}
						</Field>
					) : (
						<span />
					)}
					<div className="flex flex-col items-end gap-1.5">
						<Button
							variant="primary"
							disabled={blocked !== null || sending}
							onClick={() => void submit()}
						>
							{sending ? "Importing…" : "Import"}
						</Button>
						{blocked && !sending && <p className="text-muted text-sm">{blocked}</p>}
					</div>
				</div>
				{error && (
					<p role="alert" className="mt-4 rounded-md bg-brick-soft px-4 py-3 text-ink text-sm">
						{error}
					</p>
				)}
			</Card>

			{result && chapters && (
				<Card title="Imported" aria-label="Imported" aria-live="polite">
					<ul className="space-y-5">
						{result.map((side) => (
							<li key={side.side}>
								<h3 className="font-medium text-ink text-sm">{SIDE_TITLES[side.side]}</h3>
								<p className="mt-1 text-ink leading-relaxed">
									{importResultText(side, titleOf(side.side))}
								</p>
								{side.skipped.length > 0 && (
									<details className="mt-2 text-sm" open={side.skipped.length <= 6}>
										<summary className="cursor-pointer text-ink-soft">
											{skippedText(side.skipped.length)}
										</summary>
										<ul className="mt-2 space-y-1 border-rule border-l-2 pl-4">
											{side.skipped.map((item) => (
												<li key={`${item.sourceRef}:${item.reason}`} className="text-ink-soft">
													<span className="break-all text-ink">{item.sourceRef}</span>
													<span className="text-muted">: {item.reason}</span>
												</li>
											))}
										</ul>
									</details>
								)}
							</li>
						))}
					</ul>
					<p className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 border-rule border-t pt-4 text-sm">
						<span className="text-ink">{nextAfterImport(chapters)}</span>
						{chapters.raw > 0 && chapters.human > 0 && (
							<Link
								to="/n/$novel/align"
								params={{ novel }}
								className="font-medium text-indigo underline underline-offset-4"
							>
								Go to the pairing
							</Link>
						)}
					</p>
				</Card>
			)}

			<p className="max-w-prose text-muted text-sm leading-relaxed">{REIMPORT_NOTE}</p>
		</div>
	);
}
