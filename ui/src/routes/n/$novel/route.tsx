// `/n/$novel`: the frame around every page of a novel. Side navigation, the
// banner for a terminal command holding the novel, the event stream and the
// live run panel; the page itself renders below the panel. While the tab is
// visible, and as soon as it becomes visible, it asks for the novel's revision
// (`getRevision`: file stats, no database) and reloads the page's data when it
// moved, so a terminal command's work, or one that started or ended after the
// page opened, shows without a reload.

import { createFileRoute, Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { type MouseEvent, useEffect } from "react";
import { getNovel, getRevision } from "../../../api/novel.ts";
import { Banner } from "../../../components/banner.tsx";
import { NovelEvents } from "../../../components/novel-events.tsx";
import { RunPanel } from "../../../components/run-panel.tsx";
import { useInBrowser } from "../../../components/use-in-browser.ts";
import { languageName, lockText, problemText } from "../../../shared/words.ts";

/**
 * The novel layout. Its loader is the novel's summary, pipeline and lock, and
 * the revision they were read at; pages below may read it. The revision is
 * taken first, so a change during the read shows as a newer revision at the
 * next poll rather than being taken for already seen.
 */
export const Route = createFileRoute("/n/$novel")({
	loader: async ({ params }) => {
		const { revision } = await getRevision({ data: { novel: params.novel } });
		const novel = await getNovel({ data: { novel: params.novel } });
		return { ...novel, revision };
	},
	component: NovelLayout,
	errorComponent: NovelError,
});

/** How often a visible page asks whether the novel changed. */
const REVISION_POLL_MS = 3000;

// The pages of a novel, in pipeline order. Paths are relative to /n/$novel.
const PAGES = [
	{ path: "", label: "Pipeline" },
	{ path: "/import", label: "Import" },
	{ path: "/align", label: "Alignment" },
	{ path: "/chapters", label: "Chapters" },
	{ path: "/glossary", label: "Glossary" },
	{ path: "/eval", label: "Eval" },
	{ path: "/export", label: "Export" },
	{ path: "/settings", label: "Settings" },
];

function NovelLayout() {
	const { novel } = Route.useParams();
	const { summary, lock, revision } = Route.useLoaderData();
	const router = useRouter();
	const busyElsewhere = lockText(lock, useInBrowser());

	// A terminal command is not streamed, and may start, save chapters and end between two
	// looks. A visible tab asks for the revision (no database read) and reloads the page's data
	// when it differs from what the loader saw; a tab that becomes visible asks at once. A lock
	// whose process died changes no file, so its liveness is compared too.
	const alive = lock?.alive ?? false;
	useEffect(() => {
		let live = true;
		const poll = () => {
			if (document.visibilityState !== "visible") return;
			getRevision({ data: { novel } })
				.then((now) => {
					const moved = now.revision !== revision || (now.lock?.alive ?? false) !== alive;
					if (live && moved) void router.invalidate();
				})
				.catch(() => {
					// A failed ask changes nothing; the next one tries again.
				});
		};
		const timer = setInterval(poll, REVISION_POLL_MS);
		document.addEventListener("visibilitychange", poll);
		return () => {
			live = false;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", poll);
		};
	}, [novel, revision, alive, router]);

	const title = summary.error === null ? summary.title : novel;
	return (
		<NovelEvents novel={novel}>
			<div className="mx-auto grid max-w-7xl gap-x-10 gap-y-6 px-6 pt-8 pb-16 md:grid-cols-[11rem_minmax(0,1fr)]">
				<aside className="md:sticky md:top-8 md:self-start">
					<Link to="/" className="text-muted text-sm hover:text-indigo">
						Your novels
					</Link>
					<h1 className="mt-3 font-serif text-2xl text-ink leading-tight">{title}</h1>
					{summary.error === null && (
						<p className="mt-1 text-muted text-sm">{languageName(summary.sourceLang)}</p>
					)}
					<nav aria-label="Novel" className="mt-6">
						<ul className="flex flex-wrap gap-x-4 gap-y-1 md:block md:space-y-0.5">
							{PAGES.map((page) => (
								<li key={page.label}>
									<NavLink href={`/n/${encodeURIComponent(novel)}${page.path}`}>
										{page.label}
									</NavLink>
								</li>
							))}
						</ul>
					</nav>
				</aside>
				<main className="min-w-0 space-y-6">
					{busyElsewhere && <Banner tone="warn">{busyElsewhere}</Banner>}
					<RunPanel novel={novel} />
					<Outlet />
				</main>
			</div>
		</NovelEvents>
	);
}

// A link inside the app by its path. Pages are added package by package, so the
// links are plain paths rather than typed routes; a plain click still navigates in place.
function NavLink({ href, children }: { href: string; children: string }) {
	const router = useRouter();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const current = decodeURIComponent(pathname.replace(/\/$/, "")) === decodeURIComponent(href);
	const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		event.preventDefault();
		void router.navigate({ href });
	};
	return (
		<a
			href={href}
			onClick={onClick}
			aria-current={current ? "page" : undefined}
			className={`block border-l-2 py-1 pl-3 text-sm transition-colors ${current ? "border-indigo font-medium text-ink" : "border-transparent text-ink-soft hover:border-rule hover:text-ink"}`}
		>
			{children}
		</a>
	);
}

function NovelError({ error }: { error: unknown }) {
	return (
		<main className="mx-auto max-w-2xl space-y-4 px-6 py-16">
			<h1 className="font-serif text-2xl">This novel cannot be opened.</h1>
			<p className="text-ink-soft leading-relaxed">{problemText(error)}</p>
			<Link to="/" className="text-indigo underline">
				Go to your novels
			</Link>
		</main>
	);
}
