// POST /api/novels/$novel/import: the import page's upload (DESIGN section 8).
// Multipart fields `raw` and `human` (files; a folder pick sends its files)
// and `minChars`. The files are saved under the novel folder and imported
// inside the novel's lock. Answers JSON the browser reads with
// `decodeImportReply` (ui/src/shared/imports.ts). A POST from another origin
// never gets here: the guard in ui/src/start.ts refuses it first.

import { createFileRoute } from "@tanstack/react-router";
import { novelDir } from "../../../../server/library.ts";
import { tasks } from "../../../../server/tasks.ts";
import type { ImportReply } from "../../../../shared/imports.ts";

const reply = (status: number, body: ImportReply) => Response.json(body, { status });

const refuse = (status: number, error: string) => reply(status, { ok: false, error });

// The EPUB minimum from the form: absent or empty keeps the importer's default.
function minCharsOf(value: FormDataEntryValue | null): number | null | "bad" {
	if (value === null || value === "") return null;
	if (typeof value !== "string" || !/^\d{1,7}$/.test(value.trim())) return "bad";
	return Number(value.trim());
}

/** The upload route. 404 for a name that is not a novel in the library, 400 with a sentence for anything refused. */
export const Route = createFileRoute("/api/novels/$novel/import")({
	server: {
		handlers: {
			POST: async ({ request, params }) => {
				try {
					novelDir(params.novel);
				} catch (error) {
					return refuse(404, error instanceof Error ? error.message : "No such novel.");
				}
				let form: FormData;
				try {
					form = await request.formData();
				} catch {
					return refuse(400, "The upload could not be read. Try again.");
				}
				const files = (field: string) =>
					form.getAll(field).filter((value) => value instanceof File);
				const minChars = minCharsOf(form.get("minChars"));
				if (minChars === "bad") {
					return refuse(400, "The minimum length must be a whole number of characters.");
				}
				try {
					const sides = await tasks().importUploads(params.novel, {
						raw: files("raw"),
						human: files("human"),
						minChars,
					});
					return reply(200, { ok: true, sides });
				} catch (error) {
					return refuse(400, error instanceof Error ? error.message : String(error));
				}
			},
		},
	},
});
