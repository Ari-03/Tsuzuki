// `tsuzuki export`: rewrite out/chapters/*.md and rebuild the EPUB from the database,
// with or without the human chapters as tsuzuki.json last saved.

import { exportNovel, setAsideChapters } from "../../app/index.ts";
import { type Command, parseFlags, print, withWorkspace } from "../context.ts";

/** Rewrites the chapter files and the EPUB. */
export const exportCommand: Command = {
	name: "export",
	summary: "Rewrite the chapter files and rebuild the EPUB",
	usage: `Usage: tsuzuki export [-C <dir>] [--with-human | --no-with-human] [--epub <path>]

Rewrites out/chapters/*.md and rebuilds the EPUB from the translations in the database.
Refused and blocked chapters, and untranslated ones between translated chapters, appear as a
one-line placeholder. Translations made before the clearance last changed are set aside
until translate runs again.

  --with-human        Put the human-translated chapters first. Saved to tsuzuki.json, so
                      a bare export and translate's own EPUB rebuilds keep doing it
  --no-with-human     Machine-translated chapters only (the default); saved the same way
  --epub <path>       Write the EPUB here (default: out/<title>.epub). Tsuzuki never
                      deletes an EPUB it wrote outside the novel folder`,
	async run(args, cli) {
		const { values } = parseFlags(args, {
			"with-human": { type: "boolean" },
			epub: { type: "string" },
		});
		const flag = values["with-human"];
		// Always under the novel's lock, so no export can publish an EPUB that a command
		// withdrew meanwhile (U38), and saving the choice writes tsuzuki.json.
		return withWorkspace(values, "export", async (workspace) => {
			const result = await exportNovel(workspace, {
				withHuman: flag ?? null,
				epubPath: values.epub ?? null,
			});
			if (result.epubPath === null) {
				const setAside = setAsideChapters(workspace.store).length;
				throw new Error(
					setAside > 0
						? `${setAside} translated ${setAside === 1 ? "chapter is" : "chapters are"} set aside until translate runs again. Run \`tsuzuki translate\`, then export.`
						: "Nothing translated yet. Run `tsuzuki translate` first.",
				);
			}
			print(cli, `Wrote ${result.chapters} chapters to ${result.epubPath}.`);
			print(cli, `Chapter files are in ${workspace.paths.chaptersDir}.`);
			return 0;
		});
	},
};
