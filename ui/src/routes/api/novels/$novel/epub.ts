// GET /api/novels/$novel/epub: downloads the novel's EPUB. The path is the
// one the server derives from tsuzuki.json, never one the browser names.
// Reading takes no lock, so it works while a run or a CLI command is going.
// A file built before the clearance generation last rose may hold a chapter
// that is blocked now (ADR 0001), so it is refused until it is built again.

import { basename } from "node:path";
import { createFileRoute } from "@tanstack/react-router";
import { readNovel } from "../../../../server/library.ts";
import { epubDownload } from "../../../../server/views.ts";

const plain = (status: number, text: string) =>
	new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

// A file name for Content-Disposition: plain ASCII for old clients, the real (often CJK) name in filename*.
function attachment(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * The download route. 404 with a sentence for an unknown novel or before the
 * first build; 409 with a sentence for a file whose stamp is not current.
 */
export const Route = createFileRoute("/api/novels/$novel/epub")({
	server: {
		handlers: {
			GET: async ({ params }) => {
				let download: ReturnType<typeof epubDownload>;
				try {
					download = readNovel(params.novel, epubDownload);
				} catch (error) {
					return plain(404, error instanceof Error ? error.message : "No such novel.");
				}
				if ("refused" in download) return plain(download.status, download.refused);
				const { path } = download;
				const file = Bun.file(path);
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
