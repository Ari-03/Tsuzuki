// What the upload route (POST /api/novels/$novel/import) answers, for both
// sides of the wire. The route is a plain server route, not a server
// function, so the browser reads its JSON back through `decodeImportReply`.

import { z } from "zod";
import type { SideImport } from "../../../src/app/index.ts";

/**
 * One imported side: chapter count, the numbers of its first and last
 * chapters, and what was left out (upload and importer). It carries no title:
 * the page looks titles up as they may be shown now (`importTitles`), so a
 * receipt left open never keeps one that was withdrawn since (U39).
 */
export type ImportedSide = Omit<SideImport, "path" | "first" | "last"> & {
	/** The first chapter's number; null when the side has none. */
	first: number | null;
	/** The last chapter's number; null when the side has none. */
	last: number | null;
};

/** The upload route's JSON body: the imported sides, raw first, or the sentence that says why not. */
export type ImportReply = { ok: true; sides: ImportedSide[] } | { ok: false; error: string };

const importReply: z.ZodType<ImportReply> = z.union([
	z.object({
		ok: z.literal(true),
		sides: z.array(
			z.object({
				side: z.enum(["raw", "human"]),
				chapters: z.number(),
				first: z.number().int().nullable(),
				last: z.number().int().nullable(),
				skipped: z.array(z.object({ sourceRef: z.string(), reason: z.string() })),
			}),
		),
	}),
	z.object({ ok: z.literal(false), error: z.string() }),
]);

/**
 * Reads the upload route's JSON body. Anything that is not a well-formed reply
 * (a proxy's error page, say) becomes `{ ok: false }` with a plain sentence.
 */
export function decodeImportReply(value: unknown): ImportReply {
	const parsed = importReply.safeParse(value);
	return parsed.success
		? parsed.data
		: { ok: false, error: "The server sent an answer Tsuzuki could not read. Try again." };
}
