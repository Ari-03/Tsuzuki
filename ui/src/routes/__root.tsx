// The HTML document around every page: head tags, the stylesheet, the scripts.

import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";
import css from "../styles.css?url";

/** The root route: document shell and the page in it. */
export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ title: "Tsuzuki" },
		],
		links: [{ rel: "stylesheet", href: css }],
	}),
	shellComponent: Document,
	component: Outlet,
	notFoundComponent: NotFound,
});

function NotFound() {
	return <main className="p-8">This page does not exist.</main>;
}

function Document({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body className="bg-white text-zinc-900 antialiased dark:bg-zinc-950 dark:text-zinc-100">
				{children}
				<Scripts />
			</body>
		</html>
	);
}
