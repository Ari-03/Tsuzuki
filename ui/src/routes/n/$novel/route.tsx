// `/n/$novel`: the frame around every page of a novel. Side navigation, the
// banner for a terminal command holding the novel, the event stream and the
// live run panel; the page itself renders below the panel. While the tab is
// visible it asks for the lock every few seconds, so a terminal command that
// starts or ends after the page opened shows without a reload.

import { createFileRoute, Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { type MouseEvent, useEffect } from "react";
import { getLock, getNovel } from "../../../api/novel.ts";
import { Banner } from "../../../components/banner.tsx";
import { NovelEvents } from "../../../components/novel-events.tsx";
import { RunPanel } from "../../../components/run-panel.tsx";
import { useInBrowser } from "../../../components/use-in-browser.ts";
import { languageName, lockText, problemText } from "../../../shared/words.ts";

/** The novel layout. Its loader is the novel's summary, pipeline and lock; pages below may read it. */
export const Route = createFileRoute("/n/$novel")({
	loader: ({ params }) => getNovel({ data: { novel: params.novel } }),
	component: NovelLayout,
	errorComponent: NovelError,
});

/** How often the page reloads its data while a terminal command holds the novel. */
const LOCK_REFRESH_MS = 5000;

/** How often a visible page asks whether the lock changed. */
const LOCK_POLL_MS = 3000;

/** The parts of a lock that change when a command starts, ends or dies. */
const lockStamp = (lock: { pid: number; startedAt: string; alive: boolean } | null) =>
	lock === null ? "" : `${lock.pid} ${lock.startedAt} ${lock.alive}`;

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
	const { summary, lock } = Route.useLoaderData();
	const router = useRouter();
	const busyElsewhere = lockText(lock, useInBrowser());

	// A CLI run is not streamed, so the tables catch up by reloading while it holds the novel.
	useEffect(() => {
		if (busyElsewhere === null) return;
		const timer = setInterval(() => void router.invalidate(), LOCK_REFRESH_MS);
		return () => clearInterval(timer);
	}, [busyElsewhere, router]);

	// A command can take the lock after the page loaded. A visible tab asks for the lock alone
	// (no database read) and reloads the page's data when it differs from what the loader saw.
	const seen = lockStamp(lock);
	useEffect(() => {
		let live = true;
		const poll = () => {
			if (document.visibilityState !== "visible") return;
			getLock({ data: { novel } })
				.then((now) => {
					if (live && lockStamp(now) !== seen) void router.invalidate();
				})
				.catch(() => {
					// A failed ask changes nothing; the next one tries again.
				});
		};
		const timer = setInterval(poll, LOCK_POLL_MS);
		document.addEventListener("visibilitychange", poll);
		return () => {
			live = false;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", poll);
		};
	}, [novel, seen, router]);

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
