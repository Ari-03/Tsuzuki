// Public surface of the knowledge package: the align, learn and prepass
// stages that turn imported chapters into what translation needs.

export {
	type AlignOptions,
	type AlignOverride,
	type AlignSummary,
	align,
	alignGroups,
	verifyStep,
	WEAK_CONFIDENCE,
} from "./align.ts";
export { assertClearance, currentLearned, notesCurrent, staleLearned } from "./clearance.ts";
export { mergeTerms, type TermObservation } from "./glossary.ts";
export { holdoutStart, learnStep } from "./learn.ts";
export { type ContentCheck, contentCheck, prepassFrom, prepassStep } from "./prepass.ts";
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
	isClean,
	isSendable,
	MINORS_REFUSAL,
	requestCostUsd,
} from "./shared.ts";
