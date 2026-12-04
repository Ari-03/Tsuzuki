// Placeholder home page until the library page (P9): shows which folder the
// server reads novels from and which bun runs it.

import { createFileRoute } from "@tanstack/react-router";
import { getServerInfo } from "../api/server-info.ts";

/** `/`: the library folder and the server's bun version. */
export const Route = createFileRoute("/")({
	loader: () => getServerInfo(),
	component: Home,
});

function Home() {
	const info = Route.useLoaderData();
	return (
		<main className="mx-auto max-w-3xl space-y-2 p-8">
			<h1 className="font-semibold text-2xl">Tsuzuki</h1>
			<p>
				Novels in <code id="library">{info.libraryRoot}</code>
			</p>
			<p className="text-sm text-zinc-500">
				Server: bun <span id="bun-version">{info.bun}</span>
				{info.fake && " · fake engine"}
			</p>
		</main>
	);
}
