// GET /api/novels/$novel/events: the novel's live event stream (DESIGN
// section 6). The first event is `hello` with the whole current state, so a
// reconnecting EventSource needs no replay.

import { createFileRoute } from "@tanstack/react-router";
import { novelDir } from "../../../../server/library.ts";
import { manager } from "../../../../server/runs.ts";
import { sseResponse } from "../../../../server/sse.ts";

/** The event stream route. 404 for a name that is not a novel in the library. */
export const Route = createFileRoute("/api/novels/$novel/events")({
	server: {
		handlers: {
			GET: ({ request, params }) => {
				try {
					novelDir(params.novel);
				} catch (error) {
					const text = error instanceof Error ? error.message : "No such novel.";
					return new Response(text, {
						status: 404,
						headers: { "content-type": "text/plain; charset=utf-8" },
					});
				}
				const runs = manager();
				return sseResponse((listener) => runs.subscribe(params.novel, listener), request.signal);
			},
		},
	},
});
