// Reading derived data under the clearance generation (ADR 0001): what is
// current, the error a stale bundle gives, and the reply cache keyed by prompt.

import { createHash } from "node:crypto";
import type { Store, Workspace } from "../core/store.ts";
import {
	type ChapterNotes,
	type ChapterRange,
	isClean,
	type Learned,
	type ModelChoice,
} from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import { type Engine, EngineError, type JsonSchema } from "../engines/engine.ts";
import { MINORS_REFUSAL } from "./shared.ts";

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

/** sha256 of the model choice (engine, model, effort, thinking) and the full prompt. */
export function promptHash(choice: ModelChoice, prefix: string, body: string): string {
	const { engine, model, effort, thinking } = choice;
	return createHash("sha256")
		.update(`${engine}\n${model}\n${effort}\n${thinking}\n${prefix}\n${body}`)
		.digest("hex");
}

// A learn prompt on `choice`, and the check its reply must pass.
type CachedPrompt<T> = {
	choice: ModelChoice;
	prefix: string;
	body: string;
	isValid: (value: unknown) => value is T;
};

// One learn request: a structured call on `choice`, booked under `rawIndex`. `sources` are the
// raw ranges whose text, or whose paired human text, the prompt carries.
type CachedRequest<T> = CachedPrompt<T> & {
	engine: Engine;
	runId: number;
	rawIndex: number | null;
	generation: number;
	json: JsonSchema;
	sources: ChapterRange[];
};

const replyKey = ({ choice, prefix, body }: CachedPrompt<unknown>) =>
	`learn:reply:${promptHash(choice, prefix, body)}`;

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
 * then saved; `costUsd` is 0 for a cached one. A refusal that names minors
 * flags every clean raw chapter of `sources` (which raises the generation),
 * so no part of the prompt is sent again, then throws.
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
	const result = await request.engine.complete(
		requestFor(choice, {
			purpose: "learn",
			prefix,
			body,
			json: request.json,
			maxOutputTokens: config.maxOutputTokens,
			cacheTtl: config.cacheTtl,
			generation: request.generation,
		}),
		signal,
	);
	store.addLedger([
		ledgerEntry(result, { runId: request.runId, purpose: "learn", rawIndex: request.rawIndex }),
	]);
	if (
		result.kind === "refusal" &&
		MINORS_REFUSAL.test(`${result.detail} ${result.category ?? ""}`)
	) {
		const flagged = flagMinors(store, request.sources);
		throw new EngineError(
			"invalid-request",
			`The provider refused a learn request naming minors. Raw chapters ${flagged.join(", ") || "(none unflagged)"} are flagged and will never be sent.`,
			{ engine: result.engine },
		);
	}
	const reply = parseJsonReply(result, isValid);
	store.setMeta(replyKey(request), JSON.stringify(reply));
	return { reply, costUsd: result.costUsd };
}

// Flags the clean notes of every raw chapter in `ranges` for minors; returns the chapters flagged.
function flagMinors(store: Store, ranges: ChapterRange[]): number[] {
	const flagged: number[] = [];
	for (const { from, to } of ranges) {
		for (let index = from; index <= to; index++) {
			const notes = store.getNotes(index);
			if (!notes || !isClean(notes)) continue;
			store.saveNotes({
				...notes,
				contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
			});
			flagged.push(index);
		}
	}
	return flagged;
}
