// Server functions for the changes that are not runs: alignment, the EPUB
// build, settings and glossary edits. Each validates its input and calls one
// task from ui/src/server/tasks.ts (or, for the glossary, runs one edit from
// ui/src/server/glossary.ts as a task), which holds the novel's lock while it writes.
// Import is an upload, so it is a server route instead (routes/api/novels/$novel/import.ts).

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { AlignOverride } from "../../../src/app/index.ts";
import * as glossary from "../server/glossary.ts";
import { readNovel } from "../server/library.ts";
import { manager } from "../server/runs.ts";
import { type Settings, tasks } from "../server/tasks.ts";
import type { RunChoice } from "../shared/events.ts";
import { novelName } from "./schemas.ts";

const range = z
	.object({ from: z.number().int().min(1), to: z.number().int().min(1) })
	.refine((r) => r.from <= r.to, "A range must start before it ends.");

const override = z.object({ raw: range, human: range }) satisfies z.ZodType<AlignOverride>;

const choice = z.object({
	engine: z.enum(["claude-api", "openai-api", "claude-plan"]),
	model: z.string().min(1),
	effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
	thinking: z.enum(["adaptive", "off"]),
}) satisfies z.ZodType<RunChoice>;

const settings = z.object({
	translate: choice,
	cheap: choice,
	fallback: choice.nullable(),
	budgetUsd: z.number().nonnegative().nullable(),
	concurrency: z.number().int().min(1).max(64),
}) satisfies z.ZodType<Settings>;

/**
 * Saves the alignment page's fixes (`overrides`), or starts over (`reset`),
 * and with `verify` checks weak pairs with the cheap model, which costs money.
 * Stop in the run panel ends the checks. Resolves with the saved alignment.
 */
export const saveAlignment = createServerFn({ method: "POST" })
	.validator(
		z.object({
			novel: novelName,
			overrides: z.array(override).max(1000),
			reset: z.boolean(),
			verify: z.boolean(),
		}),
	)
	.handler(({ data: { novel, ...input } }) => tasks().saveAlignment(novel, input));

/** Builds the EPUB, remembering a changed "fan-translated chapters first" choice. */
export const buildEpub = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, withHuman: z.boolean() }))
	.handler(({ data }) => tasks().buildEpub(data.novel, data.withHuman));

/** Saves models, budget and chapters at once. Refused while a run is going. */
export const saveSettings = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, settings }))
	.handler(({ data }) => tasks().saveSettings(data.novel, data.settings));

const lines = z.array(z.string().max(500)).max(100);

const glossaryEdit = z.object({
	source: z.string().max(200),
	rendering: z.string().max(500),
	type: z.enum(["character", "place", "organization", "skill", "item", "title", "other"]),
	gender: z.enum(["male", "female", "other", "unknown"]),
	status: z.enum(["locked", "provisional"]),
	aliases: lines,
	acceptedRenderings: lines,
	note: z.string().max(2000).nullable(),
	allowShort: z.boolean(),
	adding: z.boolean(),
}) satisfies z.ZodType<glossary.GlossaryEdit>;

/**
 * Adds a glossary term or changes one, saving it as set by the owner. A
 * glossary task, so it is refused while a run or another change is going.
 * The checks run once before the lock, so a refusal is a sentence and not a
 * failed task. Resolves with the saved entry.
 */
export const saveGlossaryEntry = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, entry: glossaryEdit }))
	.handler(({ data }) => {
		readNovel(data.novel, (workspace) =>
			glossary.checkGlossaryChange(workspace, { save: data.entry }),
		);
		return manager().task(data.novel, "glossary", (workspace) =>
			glossary.saveGlossaryEntry(workspace, data.entry),
		);
	});

/** Deletes a glossary term the owner set. A glossary task, like `saveGlossaryEntry`. */
export const deleteGlossaryEntry = createServerFn({ method: "POST" })
	.validator(z.object({ novel: novelName, source: z.string().min(1).max(200) }))
	.handler(({ data }) => {
		readNovel(data.novel, (workspace) =>
			glossary.checkGlossaryChange(workspace, { delete: data.source }),
		);
		return manager().task(data.novel, "glossary", (workspace) =>
			glossary.deleteGlossaryEntry(workspace, data.source),
		);
	});
