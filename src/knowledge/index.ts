// Public surface of the knowledge package: the align, learn and prepass
// stages that turn imported chapters into what translation needs.

export { type AlignOptions, type AlignOverride, align, WEAK_CONFIDENCE } from "./align.ts";
export { mergeTerms, type TermObservation } from "./glossary.ts";
export { holdoutStart, learnStep, termsKey } from "./learn.ts";
export { type ContentCheck, contentCheck, prepassStep } from "./prepass.ts";
export {
	isNotesReply,
	isSameReply,
	isStyleReply,
	isTerm,
	isTermsReply,
	isVoicesReply,
	NOTES_SCHEMA,
	SAME_SCHEMA,
	STYLE_SCHEMA,
	TERMS_SCHEMA,
	VOICES_SCHEMA,
} from "./schemas.ts";
export {
	basisOf,
	type ClearedNotes,
	notesCleared,
	sendableGlossary,
	sendableLearned,
} from "./sendable.ts";
export {
	BudgetReached,
	budgetGuard,
	chapterBasis,
	isClean,
	isCleared,
	isSendable,
	joinBasis,
	MINORS_REFUSAL,
} from "./shared.ts";
