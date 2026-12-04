// Reading derived data under the clearance generation (ADR 0001): what is
// current, the error a stale bundle gives, and the reply cache keyed by prompt.

import type { Store, Workspace } from "../core/store.ts";
import {
	type ChapterNotes,
	type ChapterRange,
	isClean,
	type Learned,
	type ModelChoice,
} from "../core/types.ts";
import {
	ledgerEntry,
	parseJsonReply,
	promptHash,
	refusalKey,
	requestFor,
} from "../engines/call.ts";
import { type Engine, EngineError, type JsonSchema } from "../engines/engine.ts";

/** The learned bundle when its stamp equals `generation`, else null. */
export function currentLearned(workspace: Workspace, generation: number): Learned | null {
	const saved = workspace.loadLearned();
	return saved?.generation === generation ? saved : null;
}

/** True when the notes are clean and their summary and terms were built at `generation`. */
export function notesCurrent(notes: ChapterNotes | null, generation: number): boolean {
	return isClean(notes) && notes?.generation === generation;
}

/** The sentence a command fails with when the bundle is missing or stale. */
export function staleLearned(store: Store): Error {
	const reason = store.clearanceReason() ?? "nothing was learned yet";
	return new Error(
		`What was learned is out of date: ${reason}. Run "tsuzuki learn", then "tsuzuki prepass".`,
	);
}

// A learn prompt on `choice`, and the check its reply must pass.
type CachedPrompt<T> = {
	choice: ModelChoice;
	prefix: string;
	body: string;
	isValid: (value: unknown) => value is T;
};

// One learn request: a structured call on `choice`, booked under `rawIndex`. `subjects` are the
// raw ranges whose text, or whose paired human text, the prompt carries (`EngineRequest.subjects`).
type CachedRequest<T> = CachedPrompt<T> & {
	engine: Engine;
	runId: number;
	rawIndex: number | null;
	generation: number;
	json: JsonSchema;
	subjects: ChapterRange[];
};

const hashOf = ({ choice, prefix, body }: CachedPrompt<unknown>) =>
	promptHash(choice, prefix, body);
const replyKey = (prompt: CachedPrompt<unknown>) => `learn:reply:${hashOf(prompt)}`;

/** The saved reply to this exact choice and prompt, or null when none passes `isValid`. */
export function cachedReply<T>(store: Store, prompt: CachedPrompt<T>): T | null {
	const saved = store.getMeta(replyKey(prompt));
	const value: unknown = saved === null ? null : JSON.parse(saved);
	return prompt.isValid(value) ? value : null;
}

/**
 * One request through `engine`, answered from `meta` when this exact choice and
 * prompt was answered before. A reply is a function of its prompt alone, so it
 * needs no stamp. A new reply is booked in the ledger under purpose `learn`,
 * then saved; `costUsd` is 0 for a cached one. A reply that does not parse
 * throws `invalid-request`. A prompt the clearance gate recorded as refused
 * for naming minors (it flagged `subjects` then) throws `invalid-request`
 * whose message says so, without a call when it was refused before; when it
 * carried no raw chapter, the message names the manual glossary entries as
 * what the owner must change.
 */
export async function cachedCall<T>(
	workspace: Workspace,
	request: CachedRequest<T>,
	signal: AbortSignal,
): Promise<{ reply: T; costUsd: number }> {
	const { store, config } = workspace;
	const { choice, prefix, body, isValid } = request;
	const cached = cachedReply(store, request);
	if (cached !== null) return { reply: cached, costUsd: 0 };
	const refused = () =>
		store.isRefusedPrompt(refusalKey(request))
			? new EngineError(
					"invalid-request",
					`The provider refused a learn request naming minors, and it is never sent again. ${
						request.subjects.length > 0
							? "The raw chapters it carried are flagged."
							: "It carried no raw chapter, only text you wrote: change the manual glossary entries it lists, then run tsuzuki learn."
					}`,
					{ engine: choice.engine },
				)
			: null;
	const before = refused();
	if (before) throw before;
	const result = await request.engine.complete(
		requestFor(choice, {
			purpose: "learn",
			prefix,
			body,
			json: request.json,
			maxOutputTokens: config.maxOutputTokens,
			cacheTtl: config.cacheTtl,
			generation: request.generation,
			subjects: request.subjects,
		}),
		signal,
	);
	store.addLedger([
		ledgerEntry(result, { runId: request.runId, purpose: "learn", rawIndex: request.rawIndex }),
	]);
	const after = refused();
	if (after) throw after;
	const reply = parseJsonReply(result, isValid);
	store.setMeta(replyKey(request), JSON.stringify(reply));
	return { reply, costUsd: result.costUsd };
}
