// `/`: the library. Every novel folder as a card, and "New novel", which
// creates a folder with a tsuzuki.json and goes to the new novel's page.

import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { createNovel, listNovels } from "../api/library.ts";
import { Badge } from "../components/badge.tsx";
import { Button } from "../components/button.tsx";
import { Card } from "../components/card.tsx";
import { Field, INPUT_CLASS } from "../components/field.tsx";
import {
	count,
	LANGUAGES,
	languageName,
	notStartedText,
	PROVIDER_CHOICES,
	problemText,
	progressText,
	spendText,
} from "../shared/words.ts";

/** The library page. */
export const Route = createFileRoute("/")({
	loader: () => listNovels(),
	component: Library,
});

type Library = Awaited<ReturnType<typeof listNovels>>;
type Summary = Library["novels"][number];

function Library() {
	const { libraryRoot, bun, novels } = Route.useLoaderData();
	return (
		<main className="mx-auto max-w-5xl px-6 pt-12 pb-16">
			<header className="mb-10">
				<p className="font-serif text-indigo text-lg italic">Tsuzuki</p>
				<h1 className="mt-1 font-serif text-4xl text-ink">Your novels</h1>
				<p className="mt-2 text-muted text-sm">
					In <span className="break-all text-ink-soft">{libraryRoot}</span>
				</p>
			</header>

			{novels.length === 0 ? (
				<p className="mb-12 max-w-xl text-ink-soft leading-relaxed">
					No novels here yet. Create one below. It becomes a folder inside the folder above, and
					everything about the novel stays in it.
				</p>
			) : (
				<ul className="mb-14 grid gap-4 md:grid-cols-2">
					{novels.map((novel) => (
						<li key={novel.id}>
							<NovelCard novel={novel} />
						</li>
					))}
				</ul>
			)}

			<NewNovel />

			<footer className="mt-16 text-muted text-xs">Running on bun {bun}</footer>
		</main>
	);
}

function NovelCard({ novel }: { novel: Summary }) {
	if (novel.error !== null) {
		return (
			<Card className="h-full border-brick/40">
				<h2 className="font-serif text-ink text-xl">{novel.id}</h2>
				<p className="mt-2 text-brick text-sm leading-relaxed">
					This folder's settings cannot be read: {novel.error}
				</p>
			</Card>
		);
	}
	const hint = notStartedText(novel.chapters);
	const share = novel.translate.total > 0 ? novel.translate.translated / novel.translate.total : 0;
	return (
		<Link
			to="/n/$novel"
			params={{ novel: novel.id }}
			className="group block h-full rounded-lg border border-rule bg-surface p-5 transition-colors hover:border-indigo/60"
		>
			<div className="flex items-baseline justify-between gap-3">
				<h2 className="font-serif text-ink text-xl group-hover:text-indigo">{novel.title}</h2>
				<span className="shrink-0 text-muted text-sm">{languageName(novel.sourceLang)}</span>
			</div>
			<p className="mt-1 text-ink-soft text-sm">
				{count(novel.chapters.raw)} raw, {count(novel.chapters.human)} fan-translated
			</p>
			{hint ? (
				<p className="mt-4 text-ink-soft text-sm">{hint}</p>
			) : (
				<div className="mt-4 space-y-1.5">
					<div className="h-1 overflow-hidden rounded-full bg-sunk">
						<div className="h-full rounded-full bg-indigo" style={{ width: `${share * 100}%` }} />
					</div>
					<p className="text-ink-soft text-sm">{progressText(novel.translate)}</p>
				</div>
			)}
			<div className="mt-3 flex items-center justify-between gap-3 text-sm">
				<span className="tabular text-muted">{spendText(novel.spend)}</span>
				{novel.lock &&
					(novel.lock.own ? (
						<Badge tone="accent">working now</Badge>
					) : (
						<Badge tone="warn">in use by a terminal command</Badge>
					))}
			</div>
		</Link>
	);
}

// A folder name from a title: letters and digits kept (any script), the rest one dash.
const folderFrom = (title: string) =>
	title
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "");

const LANG_IDS = ["zh", "ko", "ja"] as const;
const PROVIDER_IDS = ["claude", "openai"] as const;

function NewNovel() {
	const navigate = useNavigate();
	const [title, setTitle] = useState("");
	const [folder, setFolder] = useState("");
	const [folderEdited, setFolderEdited] = useState(false);
	const [author, setAuthor] = useState("");
	const [lang, setLang] = useState<(typeof LANG_IDS)[number]>("zh");
	const [provider, setProvider] = useState<(typeof PROVIDER_IDS)[number]>("claude");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const folderName = folderEdited ? folder : folderFrom(title);

	async function submit(event: FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const { id } = await createNovel({
				data: { title, folder: folderName, author, lang, provider },
			});
			await navigate({ to: "/n/$novel/import", params: { novel: id } });
		} catch (failure) {
			setError(problemText(failure));
			setBusy(false);
		}
	}

	return (
		<Card title="New novel" id="new-novel">
			<form onSubmit={submit} className="space-y-5">
				<div className="grid gap-4 md:grid-cols-2">
					<Field label="Title">
						{(props) => (
							<input
								{...props}
								className={`${INPUT_CLASS} w-full`}
								value={title}
								onChange={(event) => setTitle(event.target.value)}
								placeholder="My Novel"
							/>
						)}
					</Field>
					<Field
						label="Folder name"
						hint="The novel's folder inside the library folder."
						error={error}
					>
						{(props) => (
							<input
								{...props}
								className={`${INPUT_CLASS} w-full`}
								value={folderName}
								onChange={(event) => {
									setFolderEdited(true);
									setFolder(event.target.value);
								}}
								placeholder="my-novel"
								required
								aria-invalid={error !== null}
							/>
						)}
					</Field>
					<Field label="Author" hint="Optional.">
						{(props) => (
							<input
								{...props}
								className={`${INPUT_CLASS} w-full`}
								value={author}
								onChange={(event) => setAuthor(event.target.value)}
							/>
						)}
					</Field>
					<fieldset className="space-y-1">
						<legend className="mb-1 font-medium text-ink-soft text-sm">
							Language of the raw novel
						</legend>
						<div className="flex flex-wrap gap-x-5 gap-y-1 pt-1">
							{LANG_IDS.map((id) => (
								<label key={id} className="flex items-center gap-2 text-sm">
									<input
										type="radio"
										name="lang"
										value={id}
										checked={lang === id}
										onChange={() => setLang(id)}
										className="accent-indigo"
									/>
									{LANGUAGES[id]}
								</label>
							))}
						</div>
					</fieldset>
				</div>
				<fieldset className="space-y-1">
					<legend className="mb-1 font-medium text-ink-soft text-sm">Translate with</legend>
					{PROVIDER_IDS.map((id) => (
						<label key={id} className="flex items-center gap-2 text-sm">
							<input
								type="radio"
								name="provider"
								value={id}
								checked={provider === id}
								onChange={() => setProvider(id)}
								className="accent-indigo"
							/>
							{PROVIDER_CHOICES[id]}
						</label>
					))}
				</fieldset>
				<div className="flex justify-end">
					<Button type="submit" variant="primary" disabled={busy || folderName === ""}>
						{busy ? "Creating…" : "Create the novel"}
					</Button>
				</div>
			</form>
		</Card>
	);
}
