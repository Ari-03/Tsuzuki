---
status: accepted
---

# Clearance generation replaces per-artifact basis

Four review rounds kept finding paths where data derived from a chapter that later became unsendable still reached a provider. Round 3 answered with a `basis` on every derived artifact, the raw chapter ranges it came from, filtered at send time in `src/knowledge/sendable.ts`. Round 4 found eight more holes (A16 to A23). Every one of them is a place where a basis was dropped, keyed by the wrong thing, checked too early, or too slow to check. We replace the basis with one workspace counter, the clearance generation. All basis code is deleted. The chapter's own flags stay as they are.

## The decision

Three rules.

1. **Build rule (unchanged).** Derived data is built only from raw chapters that are sendable when it is built (`isSendable`), and from derived data that is current when it is read.
2. **Stamp rule.** The store keeps a counter, `meta.clearance_generation`. The store raises it inside the same transaction as any write that could make existing derived data wrong. Everything derived carries the generation its builder read before it read any input. A stamp is current when it equals the counter. Stale data is never repaired or re-cleared. It is rebuilt.
3. **Gate rule.** A request to a provider is itself a derived artifact. `EngineRequest` gets a required `generation` field. One wrapper, `clearanceGate`, sits directly above the provider adapter and inside the retry loop. Before each physical attempt it reads the counter and throws `clearance-changed` when it differs from the request's stamp.

Why this is sound. Take any request that passes the gate with stamp g. The counter still equals g, so since its builder read g no chapter lost clearance, no text changed, the alignment and the holdout did not change. Its raw inputs were sendable when read and still are, with the same text. Its derived inputs had stamp g when read, so the same argument applies to them. There is no provenance chain to record, so there is none to forget.

The proof does not depend on which artifact fed which. That is the point. The basis design needed every builder to list its inputs correctly, forever.

## Events that raise the counter

All four live in `src/store/db.ts`, each in the transaction of the write that causes it. There is no public bump method, so no caller can forget one or add one.

| Event | Where | Reason text saved in `meta.clearance_reason` |
|---|---|---|
| A raw chapter's notes go from clean to not clean (flagged for minors, or check refused) | `saveNotes` | `raw chapter N was flagged for sexual content involving minors` or `the content check of raw chapter N was refused` |
| An existing chapter on either side is replaced with different text or removed | `replaceChapters` | `raw chapters were reimported with changed text` (or `human`) |
| The saved alignment's ranges differ from the stored ones | `saveAlignment` | `the alignment changed` |
| The holdout start changes from one saved value to another | `setHoldout` (new) | `the holdout changed` |

What does not raise it, on purpose:

- A chapter flagged at its first check. It was never sendable, so nothing was built from it.
- A chapter gaining clean notes. That only makes more data sendable.
- New chapters appended by an import. Nothing derives from them yet.
- `align --verify` marking a group `verified`. The ranges are the same.
- The first `setHoldout` on a novel.

`saveNotes` also refuses to replace not-clean notes with clean ones. A flag clears only when the text changes, and `replaceChapters` deletes the notes then.

`setMeta` rejects the keys `clearance_generation`, `clearance_reason` and `holdout_raw_from`, so the generic setter cannot go around these methods.

## What is stamped, and where

| Artifact | Stamp | Read as current when |
|---|---|---|
| Learned bundle (glossary, style guide, examples, voices, length ratio) | `meta.learned_generation` | it equals the counter (`currentLearned`) |
| Notes summary and terms | `chapter_notes.generation` (new column) | the notes are clean and the column equals the counter |
| Translation text and findings | `translations.generation` (new column) | it equals the counter. Read for display, export and scoring only through `releasedTranslation` ([ADR 0002](0002-release-and-publish.md)) |
| A provider request | `EngineRequest.generation` | the gate, before each attempt |

Each step builder (`learnStep`, `prepassStep`, `translateStep`, `align` with `--verify`, the eval report) reads the counter once, first, and uses that one number for every comparison and every stamp in the run. It never re-reads. If the counter moves, the gate stops the run.

Flags are not stamped. `isClean` and `isSendable` read a chapter's own notes exactly as today.

### Reply caches need no stamp

A model reply is a function of its prompt and nothing else. A reply saved under a hash of the model choice and the full prompt may be reused whenever a prompt built now, from data that is sendable now, hashes the same. The hash covers the chapter text, so a reimport or a narrowed group changes it.

This already exists for learn's style and voices calls (`learn:reply:<hash>`). Two more uses:

- **Learn's terms calls** move to the same cache. The `learn:terms:<rawFrom>` keys, which named a group by its first chapter number, are deleted.
- **Notes** record `chapter_notes.prompt_hash`. When a prepass finds clean notes with a stale stamp and the prompt it would send now has the same hash, it restamps the row without a call.

So a rebuild after a flag costs close to nothing. Learn replays cached replies. The prepass restamps every row whose prompt did not change, which is all of them unless the human glossary changed.

To keep those hashes stable, the content check's prefix holds only human and manual glossary entries (as today), and the voices call picks its characters from human and manual entries only.

## Atomicity of the learned bundle

The stamp lives in SQLite, the files stay hand-editable under `learned/`. `saveLearned(learned, generation)` does three things in order:

1. delete `meta.learned_generation`,
2. write the files,
3. set `meta.learned_generation` to `generation`.

A failure anywhere in step 2 leaves no stamp, so the whole bundle is withheld until `learn` runs again. `style-basis.json` no longer exists, so there is no second file to pair wrongly.

Keeping the stamp in the database has a second effect I want. Copying `learned/` into another novel folder, or deleting `tsuzuki.db`, carries no clearance with it.

A partial save (the prepass writes only the glossary) follows the same three steps. Its precondition is that the caller loaded a current bundle at the generation it stamps.

When `learn` finds a current bundle it merges into it as today, so hand-locked entries survive. When the bundle is stale or missing it starts from the `manual` entries alone and rebuilds the rest. Hand edits to non-manual entries are lost in that case, and `learn` says so.

## The gate

`clearanceGate(engines, store)` in `src/engines/gate.ts` wraps a provider. For each call it runs the retry loop, and inside the loop, before each attempt:

```ts
if (store.clearance() !== request.generation) {
	throw new EngineError("clearance-changed", store.clearanceReason() ?? "the clearance changed", { engine: engine.id });
}
return engine.complete(request, signal);
```

That is one indexed meta read per attempt. `withRetries` leaves the factory, so the gate is the only place that retries and no retry can skip it. `runStep` and the `align` command build their provider through one helper, `workspaceEngines`, so injected fake engines get the same gate.

Because a request is valid exactly while the counter equals its stamp, nothing needs rebuilding between attempts. The translate worker builds its prompt once per chapter and the prefix once per run.

The check and the call to the adapter are synchronous with each other. A request the adapter already holds when a flag lands cannot be recalled. That window existed before and stays.

## Pause

`clearance-changed` joins the kinds that pause a run. In-flight jobs drain and save their results with the old stamp, which makes them stale. `runStep` then ends the run as `paused` even on a TTY, because nothing inside that process can fix it and `learn` needs the lock. The message:

> translate paused: raw chapter 212 was flagged for sexual content involving minors. What was learned and noted before that is out of date and is not sent. Run `tsuzuki learn`, then `tsuzuki prepass`, then run this command again.

A command started while the bundle is stale fails before any call with the same reason and the same two commands. `status` shows whether the learned data is current.

## Migration, schema 2 to 3

In the upgrade transaction:

- `chapter_notes` gains `generation INTEGER` and `prompt_hash TEXT`, and loses `basis_json`.
- `translations` gains `generation INTEGER`.
- `meta.clearance_generation` is set to 1, with reason `this novel folder was last used by an older Tsuzuki`. `meta.learned_generation` is absent.
- `learn:terms:%` meta rows are deleted. `learn:reply:%` and `eval-judge:%` rows are keyed by prompt hash and stay.

Every existing stamp is NULL, so every existing artifact is stale. Flags are kept, so no chapter loses its block. The owner runs `learn` and `prepass` once. Old `basis` fields in `learned/*.json` and in `detail_json` are ignored on read and dropped at the next write. `learned/style-basis.json` is ignored and left in place (round 5: Tsuzuki deletes only files it recorded writing, [ADR 0002](0002-release-and-publish.md)). No owner data exists yet, so this costs nothing in practice.

## What gets deleted

- `src/knowledge/sendable.ts`, all of it: `basisOf`, `ClearedNotes`, `notesCleared`, `sendableGlossary`, `sendableLearned`. `holdoutFromOf` and `prepassObservations` move to `prepass.ts`, the latter without a basis.
- `src/knowledge/shared.ts`: `isRange`, `isCleared`, `joinBasis`, `chapterBasis`.
- `src/core/types.ts`: `Basis`, and the fields `GlossaryEntry.basis`, `VoiceSheet.basis`, `Learned.styleBasis`, `ExamplePassage.raw`, `ChapterNotes.basis`, `ChapterPrompt.basis`, `Translation.basis`.
- `src/knowledge/glossary.ts`: `TermObservation.basis` and the basis joins in `mergeTerms` and `buildEntry`.
- `src/knowledge/learn.ts`: `termsKey`, `storedTerms`, the `splitChanged` branch, the sendability re-reads between the style and voices calls, every basis it records.
- `src/translate/step.ts`: `sendableNow`, `prefixNow`, `sameItems`, the per-attempt `promptNow`, the worker's own `retrying` loop, the notes re-reads before each attempt and before the fallback, the "blocked meanwhile" branch.
- `src/translate/prompt.ts`: the basis computed in `buildChapterPrompt`.
- `src/engines/factory.ts`: `withRetries` and `REBUILT_PURPOSES`. `retrying` moves to `gate.ts`.
- `src/store`: `style-basis.json` and its path, `basis_json`, `DoneDetail.basis`, and the two meta deletes in `replaceChapters`.

## How each round-4 finding closes

| Finding | Closure |
|---|---|
| A16 retry findings lose the earlier row's basis | By construction. A row's findings are sent only while the row's stamp is current. Any flag raises the counter, so every earlier row is stale, however many retries deep the quote travelled. |
| A17 cached terms keyed by first raw index | By construction. Terms are cached under the hash of the prompt, which holds the group's full text. A narrowed group is a different prompt. The alignment change also raises the counter. |
| A18 prefix built before the retry | By construction. The gate runs inside the retry loop, and a flag during the backoff raises the counter. |
| A19 basis names numbers, not text revisions | By construction. A stale stamp never becomes current again. The flag raised the counter, the reimport raised it again, and reply caches are keyed by text. |
| A20 guide written, basis write fails | By construction. One stamp for the bundle, cleared before the first file write and set after the last. |
| A21 length-ratio bounds include blocked groups | Explicit. The length ratio is computed from the sendable training groups, like the rest of the bundle, and lives under the bundle's stamp. See the rejected option below. |
| A22 prepass merges into the unfiltered glossary | By construction. The prepass requires a current bundle and merges only into it. A current bundle has no entry from a blocked chapter. |
| A23 68k notes reads per call | By construction. One meta read per attempt. Currency is an integer comparison against the run's generation. |

## Considered options

**Keep the basis and patch A16 to A23.** Rejected. Four rounds show the failure is structural. Each new builder or cache is one more place to get a basis wrong, and A19 shows a basis of chapter numbers is not even the right thing to record.

**Hybrid, generation plus basis for cheap partial invalidation.** Rejected. The only thing a basis would buy is skipping a rebuild, and prompt-hash reply reuse already makes the rebuild nearly free without any provenance.

**Generic wording for length-ratio feedback (the orchestrator's A21 fix).** Rejected as unneeded. Once the ratio is built from sendable groups only, it is ordinary bundle data covered by the stamp. A rule with no exceptions is easier to check than a list of numbers that must never be sent.

**Re-check each artifact's stamp before each attempt (the orchestrator's wording).** Simplified. The request carries one stamp, so one comparison covers everything in it.

## Consequences

- Any clearance change stops `translate`, `eval` and `prepass` until `learn` and `prepass` have run again. Clean to flagged after a clean check is rare (a provider's minors refusal on a prepass-clean chapter, or a reimport), and the rebuild replays cached replies.
- Fixing an alignment by hand now invalidates what was learned through the wrong pairing. Before, it did not.
- Translate and eval rows saved before a change are stale. The next run restamps those whose prompt is unchanged and translates the rest again (ADR 0002).
- A `--retry-flagged` run after a change goes without the "last attempt" note for rows saved before it.
- Hand edits to glossary entries that are not `manual` are lost when learn rebuilds a stale bundle.

## Addendum: refusals

Round 5 (A24 to A30) found refusals naming minors handled in each caller, each with its own idea of what to flag. They now go through one place, the gate, and the events table above gains two rows.

| Event | Where | Reason text saved in `meta.clearance_reason` |
|---|---|---|
| A refusal naming minors flags the request's `subjects` | `blockForMinors` | `raw chapters N, M were flagged for sexual content involving minors` |
| A flag spreads to a clean copy of the same text at another index | `saveNotes`, `blockForMinors` | the same reason, naming every chapter that lost clean notes |

- **One stamp, one subject list.** `EngineRequest.subjects` is required next to `generation`: the raw ranges whose text, or whose paired human text, the request carries. The gate matches a refusal naming minors, or an `ok` reply to a JSON request that names minors and is not the schema's object (never a `truncated` one), and calls `blockForMinors(subjects, refusalKey, model)` through `recordMinorsRefusal` before it returns the result. That one transaction records the prompt in `refused_prompts`, flags every subject, and raises the counter once when any chapter lost clean notes. A failed write becomes `clearance-changed`, so the run pauses instead of retrying the refused request. Callers no longer flag anything; translate's plain-text check is the only other caller of `recordMinorsRefusal`.
- **Refused prompts.** Before each attempt the gate also rejects with `clearance-changed` a request whose `refusalKey` (sha256 of prefix and body, without the model choice) is in `refused_prompts`, so the exact prompt is never sent again, on any choice and whatever the generation, and a request whose subjects include a blocked chapter.
- **Blocks belong to the text.** Notes that are not clean record the text's sha256 in `blocked_texts` when they land, and every other raw chapter with that text is flagged in the same transaction. Clean notes for a blocked text are saved flagged.
- **align --set.** A changed alignment is saved, and the counter raised, before `--verify` builds anything to send.
- **Schema 4** adds `refused_prompts` and backfills `blocked_texts` from existing flags, raising the counter only when a clean copy was flagged.

## Addendum: release and publish

The stamp rule was enforced for requests only. [ADR 0002](0002-release-and-publish.md) enforces it for text that is shown, exported or scored (`releasedTranslation`, `releasedChapter`), adds `translations.prompt_hash` so a stale translation is restamped when its prompt is unchanged, and replaces the EPUB's generation stamp with a manifest of what the file holds. `saveLearned` writes the bundle's stamp as `"<generation> <nonce>"`, and `loadLearned` reads it before and after the files, so a save that overlaps a read makes the bundle read as stale.

Declined (A28): a translate refusal flags only the target chapter, not its context (examples, the previous tail, summaries). A request-level refusal cannot be pinned on one context source, and flagging all of them would block chapters that passed their own check. This is an owner decision, recorded in ARCHITECTURE section 10.
