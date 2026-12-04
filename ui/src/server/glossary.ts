// Hand edits to learned/glossary.json (P16; DESIGN section 9, "Glossary").
// Each call reads the file, changes one entry, checks the whole glossary and
// writes it back atomically. A saved entry is always `manual`, the one origin
// learn keeps when it rebuilds a stale bundle (ADR 0001). Neither function
// touches the bundle's stamp (meta.learned_generation) or calls saveLearned,
// so an edit can never make a stale bundle look current. While the bundle is
// stale, a learned entry cannot be saved: that would keep its fields, built
// from data that lost clearance, through the next learn. What the owner can
// see is `releasedLearned` (ADR 0002); a clash with an entry it hides is
// refused with one sentence that names nothing from that entry. The callers
// run them inside `RunManager.task(novel, "glossary", ...)`, which holds the lock.

import { createHash } from "node:crypto";
import { z } from "zod";
import { releasedLearned } from "../../../src/app/index.ts";
import { readInside, writeFileAtomic } from "../../../src/core/fs.ts";
import type { Workspace } from "../../../src/core/store.ts";
import type { Glossary, GlossaryEntry } from "../../../src/core/types.ts";
import {
	aliasOfText,
	alreadyThereText,
	GLOSSARY_REFUSALS,
	goneText,
	ownEntryText,
	unreadableText,
} from "../shared/words-glossary-edit.ts";

/**
 * What the edit dialog sends: the fields the owner can change, whether this
 * is a new term, and the `entryVersion` of the entry as the dialog opened it
 * (null for a new term).
 */
export type GlossaryEdit = Pick<
	GlossaryEntry,
	| "source"
	| "rendering"
	| "type"
	| "gender"
	| "status"
	| "aliases"
	| "acceptedRenderings"
	| "note"
	| "allowShort"
> & { adding: boolean; version: string | null };

/**
 * A short hash of every field of `entry`. The glossary page sends it with each
 * entry; the edit dialog is keyed by it and sends it back with Save, which is
 * refused when the entry on disk has another version, as after Learn rebuilt
 * it while the dialog was open (U56).
 */
export function entryVersion(entry: GlossaryEntry): string {
	const fields = [
		entry.source,
		entry.rendering,
		entry.type,
		entry.gender,
		entry.aliases,
		entry.status,
		entry.origin,
		entry.acceptedRenderings,
		entry.reading,
		entry.allowShort,
		entry.chapterCount,
		entry.firstSeen,
		entry.note,
	];
	return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16);
}

const termType = z.enum(["character", "place", "organization", "skill", "item", "title", "other"]);

const gender = z.enum(["male", "female", "other", "unknown"]);

const form = z.string().min(1);

const entrySchema = z.object({
	source: form,
	rendering: form,
	type: termType,
	gender,
	aliases: z.array(form),
	status: z.enum(["locked", "provisional"]),
	origin: z.enum(["human", "prepass", "manual"]),
	acceptedRenderings: z.array(form),
	reading: z.string().nullable(),
	allowShort: z.boolean(),
	chapterCount: z.number().int().nonnegative(),
	firstSeen: z.number().int().nonnegative(),
	note: z.string().nullable(),
}) satisfies z.ZodType<GlossaryEntry>;

// The whole file. Unknown fields (an old `basis`) are dropped, as the next learn would drop them.
const glossarySchema = z
	.object({
		version: z.literal(1),
		sourceLang: z.enum(["zh", "ko", "ja"]),
		entries: z.array(entrySchema),
	})
	.superRefine(({ entries }, context) => {
		const seen = new Set<string>();
		for (const { source } of entries) {
			if (seen.has(source))
				context.addIssue({ code: "custom", message: `${source} is listed twice.` });
			seen.add(source);
		}
	}) satisfies z.ZodType<Glossary>;

// Code-unit order, as mergeTerms sorts, so the file never depends on the machine's locale.
const bySource = (a: GlossaryEntry, b: GlossaryEntry) =>
	a.source < b.source ? -1 : a.source > b.source ? 1 : 0;

// A source form as the glossary stores it: NFC, no outer spaces (normalizeTerm for zh and ko;
// a Japanese form with ruby still matches, because matching strips ruby from every form).
const tidy = (text: string) => text.normalize("NFC").trim();

// Trimmed, without empties, duplicates or `except`, in the order given.
const tidyList = (items: string[], except: string) =>
	[...new Set(items.map(tidy))].filter((item) => item !== "" && item !== except);

const issueText = (error: z.ZodError) => error.issues[0]?.message ?? "";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// What of the bundle the owner may see (`releasedLearned`): whether it is current, and
// which entries it hides. A bundle that cannot be read releases nothing.
function released(workspace: Workspace) {
	try {
		const { current, glossary } = releasedLearned(workspace);
		const shown = new Set(glossary.map((entry) => entry.source));
		return { current, hidden: (entry: GlossaryEntry) => !shown.has(entry.source) };
	} catch {
		return { current: false, hidden: () => true };
	}
}

type Released = ReturnType<typeof released>;

// The glossary on disk, checked, and what of it is released. Refuses before
// learn, for a link that leads out of the novel folder, and when the file does
// not pass the check. While the bundle is not released, the file may hold terms
// the owner cannot see, and a parse or check error can quote one, so the
// refusal is one sentence that names nothing from the file (U44).
function readGlossary(workspace: Workspace): { glossary: Glossary; bundle: Released } {
	let bytes: Buffer | null;
	try {
		bytes = readInside(workspace.paths.root, workspace.paths.glossary);
	} catch (error) {
		throw new Error(unreadableText(messageOf(error)));
	}
	if (bytes === null) throw new Error(GLOSSARY_REFUSALS.notLearned);
	const bundle = released(workspace);
	const unreadable = (detail: string) =>
		new Error(bundle.current ? unreadableText(detail) : GLOSSARY_REFUSALS.unreadableWhileStale);
	let json: unknown;
	try {
		json = JSON.parse(bytes.toString("utf8"));
	} catch (error) {
		throw unreadable(messageOf(error));
	}
	const parsed = glossarySchema.safeParse(json);
	if (!parsed.success) throw unreadable(issueText(parsed.error));
	return { glossary: parsed.data, bundle };
}

// The changed glossary, sorted and checked as a whole.
function checked(glossary: Glossary): Glossary {
	const parsed = glossarySchema.safeParse({
		...glossary,
		entries: glossary.entries.toSorted(bySource),
	});
	if (!parsed.success) throw new Error(issueText(parsed.error));
	return parsed.data;
}

// Replaces the file in one rename, so a reader sees the old glossary or the new one.
async function writeGlossary(workspace: Workspace, glossary: Glossary): Promise<void> {
	await writeFileAtomic(workspace.paths.glossary, `${JSON.stringify(glossary, null, 2)}\n`);
}

// The glossary with `edit` applied, and the saved entry. Throws the refusals; writes nothing.
function edited(workspace: Workspace, edit: GlossaryEdit) {
	const { glossary, bundle } = readGlossary(workspace);
	const source = tidy(edit.source);
	const rendering = edit.rendering.trim();
	if (source === "") throw new Error(GLOSSARY_REFUSALS.noSource);
	if (rendering === "") throw new Error(GLOSSARY_REFUSALS.noRendering);

	// A refusal that would name an entry the owner cannot see names nothing.
	const clash = (entry: GlossaryEntry, text: string) =>
		new Error(bundle.hidden(entry) ? GLOSSARY_REFUSALS.hiddenClash : text);

	const current = glossary.entries.find((entry) => entry.source === source);
	const others = glossary.entries.filter((entry) => entry !== current);
	if (edit.adding && current) throw clash(current, alreadyThereText(source));
	if (!edit.adding && !current) throw new Error(goneText(source));
	// Names nothing from the entry, so it is safe whatever the bundle hides now.
	if (current && !edit.adding && edit.version !== entryVersion(current)) {
		throw new Error(GLOSSARY_REFUSALS.changed);
	}
	if (current && current.origin !== "manual" && !bundle.current) {
		throw new Error(GLOSSARY_REFUSALS.staleLearned);
	}
	const owner = others.find((entry) => entry.aliases.includes(source));
	if (edit.adding && owner) throw clash(owner, aliasOfText(source, owner.source));
	const aliases = tidyList(edit.aliases, source);
	const taken = others.find((entry) => aliases.includes(entry.source));
	if (taken !== undefined) throw clash(taken, ownEntryText(taken.source));

	const note = edit.note?.trim() ?? "";
	const entry: GlossaryEntry = {
		reading: null,
		chapterCount: 0,
		firstSeen: 0,
		...current,
		source,
		rendering,
		type: edit.type,
		gender: edit.gender,
		status: edit.status,
		aliases,
		acceptedRenderings: tidyList(edit.acceptedRenderings, rendering),
		note: note === "" ? null : note,
		allowShort: edit.allowShort,
		origin: "manual",
	};
	return { glossary: checked({ ...glossary, entries: [...others, entry] }), entry };
}

// The glossary without the entry for `source`. Throws the refusals; writes nothing.
function without(workspace: Workspace, source: string): Glossary {
	const { glossary } = readGlossary(workspace);
	const current = glossary.entries.find((entry) => entry.source === tidy(source));
	if (!current) throw new Error(goneText(tidy(source)));
	if (current.origin !== "manual") throw new Error(GLOSSARY_REFUSALS.onlyManual);
	return checked({ ...glossary, entries: glossary.entries.filter((entry) => entry !== current) });
}

/** One glossary change, as `checkGlossaryChange` takes it. */
export type GlossaryChange = { save: GlossaryEdit } | { delete: string };

/**
 * Runs the checks of a save or delete without writing. The server functions
 * call it before taking the lock, so an ordinary refusal comes back as a
 * sentence and does not show as a failed task; the locked call checks again.
 */
export function checkGlossaryChange(workspace: Workspace, change: GlossaryChange): void {
	if ("save" in change) edited(workspace, change.save);
	else without(workspace, change.delete);
}

/**
 * Adds an entry, or changes the one with the same source, and saves it as
 * `manual`. A changed entry keeps what learn counted (chapters seen in, first
 * seen, reading); a new one starts at zero. Refuses an added source that is
 * already there or is another entry's other form, an other form that has an
 * entry of its own, an edit of an entry that is gone, and an edit of a learned
 * entry while the bundle is stale, and an edit of an entry that changed
 * since the dialog opened it (`entryVersion`). Returns the saved entry.
 */
export async function saveGlossaryEntry(
	workspace: Workspace,
	edit: GlossaryEdit,
): Promise<GlossaryEntry> {
	const { glossary, entry } = edited(workspace, edit);
	await writeGlossary(workspace, glossary);
	return entry;
}

/**
 * Removes the entry for `source`. Only a `manual` entry can go: a learned one
 * would come back with the next learn, so the owner changes it instead.
 */
export async function deleteGlossaryEntry(workspace: Workspace, source: string): Promise<void> {
	await writeGlossary(workspace, without(workspace, source));
}
