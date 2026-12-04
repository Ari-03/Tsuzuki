// GET /api/novels/$novel/epub: downloads the novel's EPUB. The path is the
// one the server derives from tsuzuki.json, never one the browser names.
// Reading takes no lock, so it works while a run or a CLI command is going.

import { basename } from "node:path";
import { createFileRoute } from "@tanstack/react-router";
import { readNovel } from "../../../../server/library.ts";

const notFound = (text: string) =>
	new Response(text, { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });

// A file name for Content-Disposition: plain ASCII for old clients, the real (often CJK) name in filename*.
function attachment(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** The download route. 404 with a sentence for an unknown novel or before the first build. */
export const Route = createFileRoute("/api/novels/$novel/epub")({
	server: {
		handlers: {
			GET: async ({ params }) => {
				let path: string;
				try {
					path = readNovel(params.novel, (workspace) => workspace.paths.epub);
				} catch (error) {
					return notFound(error instanceof Error ? error.message : "No such novel.");
				}
				const file = Bun.file(path);
				if (!(await file.exists())) {
					return notFound("There is no EPUB yet. Build it on the Export page first.");
				}
				return new Response(file, {
					headers: {
						"content-type": "application/epub+zip",
						"content-disposition": attachment(basename(path)),
						"cache-control": "no-store",
					},
				});
			},
		},
	},
});
