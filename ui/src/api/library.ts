// Server functions for the library page: the novels in the library folder and
// "New novel". The browser names a novel only by its folder name.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
	createNovel as createNovelFolder,
	isNovelProvider,
	type NovelProvider,
	SOURCE_LANGS,
} from "../../../src/app/index.ts";
import { isNovelId, novelIds } from "../server/library.ts";
import { runtime } from "../server/runtime.ts";
import { novelSummary } from "../server/views.ts";

/** What every page needs to know about the server: whether it runs on the fake engine. */
export const getServerFacts = createServerFn({ method: "GET" }).handler(() => ({
	fake: runtime().fake,
}));

/** Every novel in the library as a card, broken ones with their error, and the server's bun version. */
export const listNovels = createServerFn({ method: "GET" }).handler(() => {
	const { libraryRoot } = runtime();
	return {
		libraryRoot,
		bun: Bun.version,
		novels: novelIds(libraryRoot).map((id) => novelSummary(id, libraryRoot)),
	};
});

// Blank text fields mean "none" (a blank title uses the folder name).
const optionalText = z
	.string()
	.trim()
	.max(500)
	.transform((text) => (text === "" ? null : text));

const NewNovelInput = z.object({
	title: optionalText,
	folder: z
		.string()
		.trim()
		.refine(
			isNovelId,
			"Use letters, digits, spaces, dots, dashes and underscores for the folder name, starting with a letter or digit.",
		),
	author: optionalText,
	lang: z.enum(SOURCE_LANGS),
	provider: z.custom<NovelProvider>(
		(value) => typeof value === "string" && isNovelProvider(value),
		"Choose Claude or OpenAI.",
	),
});

/**
 * Creates a novel folder in the library with a tsuzuki.json and returns its id.
 * Refuses a folder name that already exists, so nothing is overwritten.
 */
export const createNovel = createServerFn({ method: "POST" })
	.validator(NewNovelInput)
	.handler(({ data }) => {
		const dir = join(runtime().libraryRoot, data.folder);
		if (existsSync(dir)) {
			throw new Error(
				`A folder named "${data.folder}" is already in the library. Pick another folder name.`,
			);
		}
		createNovelFolder(dir, {
			title: data.title,
			author: data.author,
			lang: data.lang,
			provider: data.provider,
		});
		return { id: data.folder };
	});
