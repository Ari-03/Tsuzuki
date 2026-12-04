// What of the learned bundle may be shown (ADR 0002). The glossary page and the
// glossary edit read the bundle only through here.

import type { Workspace } from "../core/store.ts";
import type { ExamplePassage, GlossaryEntry, VoiceSheet } from "../core/types.ts";

/** The learned bundle as it may be shown. */
export type ReleasedLearned = {
	/** Learn has written a glossary. */
	exists: boolean;
	/** Stamped at the current clearance generation, so all of it may be shown. */
	current: boolean;
	/** Why it is not current, as a clause for messages. Null when it is. */
	reason: string | null;
	/** Every entry when current; otherwise only the owner's `manual` entries. */
	glossary: GlossaryEntry[];
	/** Entries withheld because the bundle is stale. */
	hidden: number;
	/** Empty unless current. */
	styleGuide: string;
	voices: VoiceSheet[];
	examples: ExamplePassage[];
};

/**
 * The bundle when it is current; otherwise only the `manual` entries, which
 * the owner wrote, and how many others are hidden. A stale bundle may hold
 * text learned from a chapter blocked since. Throws a plain sentence when a
 * learned file is a link that leads out of the novel folder (`loadLearned`).
 */
export function releasedLearned(workspace: Workspace): ReleasedLearned {
	const { store } = workspace;
	const bundle = workspace.loadLearned();
	if (bundle === null) {
		return {
			exists: false,
			current: false,
			reason: "nothing was learned yet",
			glossary: [],
			hidden: 0,
			styleGuide: "",
			voices: [],
			examples: [],
		};
	}
	if (bundle.generation === store.clearance()) {
		const { glossary, styleGuide, voices, examples } = bundle;
		return {
			exists: true,
			current: true,
			reason: null,
			glossary: glossary.entries,
			hidden: 0,
			styleGuide,
			voices,
			examples,
		};
	}
	const manual = bundle.glossary.entries.filter((entry) => entry.origin === "manual");
	return {
		exists: true,
		current: false,
		reason: store.clearanceReason() ?? "the clearance changed",
		glossary: manual,
		hidden: bundle.glossary.entries.length - manual.length,
		styleGuide: "",
		voices: [],
		examples: [],
	};
}
