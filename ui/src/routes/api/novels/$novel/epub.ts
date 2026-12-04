// GET /api/novels/$novel/epub: downloads the novel's EPUB. The path is the
// one the server derives from tsuzuki.json, never one the browser names.
// Reading takes no lock, so it works while a run or a CLI command is going.
// A file its manifest no longer vouches for (ADR 0002) is refused until it is
// built again, and what is sent is the bytes that were checked.

import { createFileRoute } from "@tanstack/react-router";
import { epubResponse, plainResponse } from "../../../../server/download.ts";
import { readNovel } from "../../../../server/library.ts";

/**
 * The download route. 404 with a sentence for an unknown novel or before the
 * first build; 409 with a sentence for a file that has to be built again.
 */
export const Route = createFileRoute("/api/novels/$novel/epub")({
	server: {
		handlers: {
			GET: async ({ params }) => {
				try {
					return readNovel(params.novel, epubResponse);
				} catch (error) {
					return plainResponse(404, error instanceof Error ? error.message : "No such novel.");
				}
			},
		},
	},
});
