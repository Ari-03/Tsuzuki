// Sentences for editing the glossary (P16): the edit dialog's labels and hints,
// and the refusals the server sends back. Both sides use them, so a test can
// check the exact sentence the owner sees. Types only from src/core.

import type { Gender } from "../../../src/core/types.ts";

/** How a character is referred to, as the gender menu says it. */
export const GENDER_NAMES: Record<Gender, string> = {
	male: "He",
	female: "She",
	other: "Other",
	unknown: "Not known",
};

/** The button over the table that opens an empty edit dialog. */
export const ADD_LABEL = "Add a term";

/** What a change to the glossary does, at the top of the dialog. */
export const EDIT_INTRO =
	"Your version is used for chapters translated from now on, and it is kept when Learn runs again.";

/** Extra line in the dialog for a term Tsuzuki learned, before it is saved. */
export const LEARNED_ENTRY_NOTE =
	"Tsuzuki learned this term from the chapters. Once you save it, it counts as set by you.";

/** Field hints in the edit dialog. */
export const FIELD_HINTS = {
	source: "Copy it from a raw chapter, exactly as it is written there.",
	rendering: "How it should read in the translation.",
	accepted: "One per line, such as a short name.",
	aliases: "One per line, in the raw chapters' language.",
	allowShort:
		"Very short names are skipped when chapters are searched, because they hide inside other words. Tick this when this one always means this term.",
	note: "Anything you want to remember about this term. Only you see it.",
};

/** The fold in the dialog that holds the less used fields. */
export const MORE_LABEL = "Short names and your note";

/** The two statuses as choices, with what each one does. */
export const STATUS_CHOICES = {
	locked: "The checks flag a chapter that renders it differently.",
	provisional: "The checks only point it out.",
};

/** The quiet line after a save. */
export const savedText = (source: string, rendering: string) =>
	`Saved. ${source} now reads “${rendering}”.`;

/** The quiet line after a delete. */
export const deletedText = (source: string) => `${source} is no longer in the glossary.`;

/** The question before a delete. */
export const deleteConfirmText = (source: string) =>
	`Delete ${source} from the glossary? Chapters already translated keep their wording.`;

/** Refusals from the server, word for word. */
export const GLOSSARY_REFUSALS = {
	notLearned:
		"Nothing is learned yet, so there is no glossary to change. Run Learn on the pipeline page first.",
	noSource: "Write the term as the raw chapters write it.",
	noRendering: "Write how the term should read in English.",
	onlyManual:
		"Only terms set by you can be deleted. This one was learned from the chapters; change it instead.",
	staleLearned:
		"What was learned is out of date, so a learned term cannot be changed now. Run Learn on the pipeline page first, or add the term again as your own once it is gone.",
	/** A clash with a learned entry that is hidden while the bundle is stale. Names nothing from that entry. */
	hiddenClash:
		"This term clashes with a learned entry that is set aside until Learn runs again, so it cannot be saved now. Run Learn on the pipeline page first.",
	/**
	 * The glossary file does not read or check while the bundle is stale. Names
	 * nothing from the file, since what is wrong may be a hidden entry (U44).
	 */
	unreadableWhileStale:
		"The glossary file could not be read, so nothing was changed. Fix it by hand, or run Learn on the pipeline page to write it again.",
	/**
	 * The entry is not the one the dialog opened (Learn rebuilt it, say). The
	 * dialog shows the same sentence over the entry as it is now (U56).
	 */
	changed:
		"This term changed since you opened it, so your changes were not saved. It shows as it is now; make your change again if you still want it.",
};

/** The glossary file on disk could not be read; nothing was changed. */
export const unreadableText = (detail: string) =>
	`The glossary file could not be read, so nothing was changed. ${detail}`;

/** An added term that is already in the glossary. */
export const alreadyThereText = (source: string) =>
	`${source} is already in the glossary. Change that entry instead.`;

/** An added term that another entry lists as one of its other forms. */
export const aliasOfText = (source: string, owner: string) =>
	`${source} is already listed as another way to write ${owner}. Change that entry instead.`;

/** One of the other forms has an entry of its own. */
export const ownEntryText = (form: string) =>
	`${form} has an entry of its own. Take it out of the other ways to write this term.`;

/** A term that went away since the page was loaded. */
export const goneText = (source: string) =>
	`${source} is no longer in the glossary. Reload the page to see it as it is now.`;
