// Server functions for the chapter table and the reader. Each opens the novel
// without its lock, reads one view and closes it, so a running CLI command is
// never in the way.

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { chapterRows, chapterView } from "../server/chapters.ts";
import { readNovel } from "../server/library.ts";
import { runtime } from "../server/runtime.ts";

/** Every raw chapter of a novel as a table row. Filtering happens in the browser. */
export const getChapters = createServerFn({ method: "GET" })
	.validator(z.object({ novel: z.string().min(1) }))
	.handler(({ data }) => readNovel(data.novel, chapterRows));

/**
 * One chapter for the reader, plus `sendTo`: the engines a refused chapter can
 * go to once more, which are those that have not refused it and are set up now.
 */
export const getChapter = createServerFn({ method: "GET" })
	.validator(
		z.object({
			novel: z.string().min(1),
			index: z.number().int(),
			purpose: z.enum(["translate", "eval"]),
			/** An eval run whose saved translation to show; omitted for the current one. */
			run: z.number().int().positive().optional(),
		}),
	)
	.handler(({ data }) =>
		readNovel(data.novel, (workspace) => {
			const chapter = chapterView(workspace, data.index, data.purpose, data.run ?? null);
			const engines = runtime().engines();
			const sendTo =
				chapter.state === "refused" && chapter.purpose === "translate"
					? chapter.untried.filter((id) => engines(id).kind === "ready")
					: [];
			return { chapter, sendTo };
		}),
	);
