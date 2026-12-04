// The HTML document around every page: head tags, the stylesheet, the scripts,
// and the fake-engine banner, which every page shows while it applies.

import { createRootRoute, HeadContent, Link, Outlet, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { getServerFacts } from "../api/library.ts";
import { Banner } from "../components/banner.tsx";
import { FAKE_ENGINE_TEXT } from "../shared/words.ts";
import css from "../styles.css?url";

/** The root route: document shell, the fake-engine banner and the page. */
export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ title: "Tsuzuki" },
		],
		links: [{ rel: "stylesheet", href: css }],
	}),
	// The engine is chosen when the server starts, so this is read once per page load.
	loader: () => getServerFacts(),
	staleTime: Number.POSITIVE_INFINITY,
	shellComponent: Document,
	component: Root,
	notFoundComponent: NotFound,
});

function Root() {
	const { fake } = Route.useLoaderData();
	return (
		<>
			{fake && (
				<div className="px-4 pt-3 sm:px-6">
					<Banner tone="warn">{FAKE_ENGINE_TEXT}</Banner>
				</div>
			)}
			<Outlet />
		</>
	);
}

function NotFound() {
	return (
		<main className="mx-auto max-w-2xl space-y-3 px-6 py-16">
			<h1 className="font-serif text-2xl">This page does not exist.</h1>
			<p className="text-ink-soft">
				<Link to="/" className="text-indigo underline">
					Go to your novels
				</Link>
			</p>
		</main>
	);
}

function Document({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body className="min-h-screen bg-paper font-sans text-ink antialiased">
				{children}
				<Scripts />
			</body>
		</html>
	);
}
