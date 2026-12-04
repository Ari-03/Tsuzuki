# Work package: clearance generation

Read `docs/adr/0001-clearance-generation.md` first. It is the spec for the why. This file is the what. Base commit `982951b`.

House rules as before: TypeScript under bun, no `any`, no non-null assertions, inferred types, a short comment above each exported definition, tests next to the code with the fake engine and no keys. Finish with `bun run check` green. This package changes contract files (`src/core/types.ts`, `src/core/store.ts`, `src/core/run.ts` is untouched, `src/engines/engine.ts`). The signatures below are the architect's change to them. Do not widen them.

The package should remove more lines from `src/` than it adds. If a step grows, stop and ask.

Build in this order. Each step compiles on its own once the next one's callers are fixed, so two builders can split it as A (steps 1 to 3) and B (steps 4 to 8) after step 1 lands.

## 1. Contracts

`src/core/types.ts`

- Delete `Basis` and the fields `GlossaryEntry.basis`, `VoiceSheet.basis`, `Learned.styleBasis`, `ExamplePassage.raw`, `ChapterNotes.basis`, `ChapterPrompt.basis`, and `basis` on the done and flagged variants of `Translation`.
- `ChapterNotes` gains `generation: number | null` (the clearance generation the summary and terms were built at, null on rows older than schema 3) and `promptHash: string | null` (sha256 of the model choice and full prompt that produced them).
- `Translation` gains `generation: number | null` on its base, for every status.
- Add `export type SavedLearned = Learned & { generation: number | null }`.

`src/core/store.ts`

```ts
interface Store {
	/** The clearance generation (ADR 0001). Raised only by the store's own writes. */
	clearance(): number;
	/** Why it was last raised, as a clause for messages. Null before the first raise. */
	clearanceReason(): string | null;
	/** Records the first holdout raw chapter. Raises the generation when it replaces a different saved value. */
	setHoldout(rawFrom: number): void;
}
interface Workspace {
	/** Reads `learned/` with its stamp. Null until learn has run. */
	loadLearned(): SavedLearned | null;
	/** Clears the stamp, writes the files for the keys given, then stamps the bundle with `generation`. */
	saveLearned(learned: Partial<Learned>, generation: number): void;
}
```

Update the doc comments of `saveNotes`, `replaceChapters` and `saveAlignment` to name when each raises the generation. Remove `WorkspacePaths.styleBasis`.

`src/engines/engine.ts`

- `EngineRequest` gains `generation: number`, documented as "the clearance generation read before anything in this request was built".
- `EngineErrorKind` gains `"clearance-changed"`. Add it to `PAUSING_KINDS`. Rewrite the `transient` line of the kinds comment: the gate retries every purpose.

`src/engines/call.ts`: `requestFor`'s `parts` gains the required `generation`.

## 2. Store (`src/store/db.ts`, `src/store/workspace.ts`)

- `SCHEMA_VERSION = 3`. Fresh schema: `chapter_notes` has `generation INTEGER, prompt_hash TEXT` and no `basis_json`; `translations` has `generation INTEGER`. A fresh database gets `clearance_generation = '1'`.
- Upgrade from 1 or 2, in the existing transaction: add the three columns if missing, `ALTER TABLE chapter_notes DROP COLUMN basis_json` if present, `DELETE FROM meta WHERE key LIKE 'learn:terms:%'`, delete `learned_generation`, set `clearance_generation = '1'` and `clearance_reason = 'this novel folder was last used by an older Tsuzuki'`.
- One private `bump(reason: string)` that increments `clearance_generation` and writes `clearance_reason`. Call it only from:
  - `saveNotes`, now a transaction. Read the stored row. If it is not clean and the new one is clean, throw. If it is clean and the new one is not, bump with `raw chapter N was flagged for sexual content involving minors` or `the content check of raw chapter N was refused`. "Clean" here is the same test as `isClean`; move that predicate to `src/core/types.ts` so the store and `shared.ts` share it.
  - `replaceChapters`, when `changed.length > 0`, with `raw chapters were reimported with changed text` (or `human`). Remove its two meta deletes (`learn:terms:%`, `holdout_raw_from`).
  - `saveAlignment`, when the list of `(raw_from, raw_to, human_from, human_to)` differs from the stored one. `confidence` and `method` do not count.
  - `setHoldout`, when a stored value exists and differs.
- `setMeta` throws for `clearance_generation`, `clearance_reason` and `holdout_raw_from`.
- Notes and translation rows round-trip the new fields. `toTranslation` ignores a `basis` left in old `detail_json`.
- `workspace.ts`: `loadLearned` adds `generation` from `meta.learned_generation` (null when absent or not an integer). `saveLearned` follows the three steps in the ADR and removes `learned/style-basis.json` if it exists. Drop the `styleBasis` path.

Tests (`db.test.ts`, `workspace.test.ts`):

1. Each of the four events raises the counter by one and sets the reason.
2. No raise for: first notes saved flagged, first notes saved clean, flagged notes saved flagged again, `saveAlignment` with the same ranges and a changed `method`, `replaceChapters` that only appends chapters, the first `setHoldout`, `setHoldout` with the same value.
3. `saveNotes` throws when clean notes would replace flagged or refused ones, and the stored row is unchanged.
4. `setMeta` throws for the three reserved keys.
5. Migration: a schema 2 database with notes (one flagged), a translation with `basis` in `detail_json`, `learn:terms:1` and `learn:reply:x` opens as schema 3 with NULL stamps, the flag intact, `learn:terms:1` gone, `learn:reply:x` kept, generation 1.
6. **A20.** Make `learned/examples.json` a directory so its write fails after `style-guide.md` was written. `saveLearned` throws, and `loadLearned().generation` is null. A following successful `saveLearned` stamps it.
7. A partial `saveLearned({ glossary }, g)` leaves the other files alone and stamps `g`.

## 3. Gate (`src/engines/gate.ts`, new; `src/engines/factory.ts`; `src/cli`)

- `gate.ts` exports `clearanceGate(engines: EngineProvider, store: Store, baseDelayMs = 500): EngineProvider` and `retrying` (moved from the factory unchanged). The wrapped `complete` is `retrying(attempt)` where `attempt` does the comparison shown in the ADR and then calls the inner engine in the same synchronous step.
- `factory.ts`: delete `withRetries` and `REBUILT_PURPOSES`. `createEngine` returns the bare adapters.
- `src/cli/context.ts`: add `workspaceEngines(cli, workspace): EngineProvider`, which is `markFakeUse(workspace, clearanceGate(cli.engines, workspace.store))`. `runStep` and the `align` command use it in place of their own `markFakeUse` call. Nothing else may hand a provider to a step that sends. `translate --dry-run` may keep the bare one because it never calls it.
- `src/cli/status-line.ts`: `describePause` for an engine pause of kind `clearance-changed` returns, interactive or not, `paused: <message>. What was learned and noted before that is out of date and is not sent. Run \`tsuzuki learn\`, then \`tsuzuki prepass\`, then run this command again.`
- `src/cli/run-step.ts`: when the controller reaches `paused` with that reason, end the run as `paused` on a TTY too (same path the non-TTY case takes).
- `src/cli/commands/status.ts`: one line, `Learned data: current` or `Learned data: out of date (<reason>). Run tsuzuki learn, then tsuzuki prepass.`

Tests (`gate.test.ts`, `run-step` or e2e):

8. A request whose stamp differs from the counter is rejected with `clearance-changed` and the inner engine is never called.
9. **A18, unit.** The inner fake throws `transient` on its first attempt and, in that same hook, the test saves flagged notes over a clean chapter. The gate makes no second attempt and rejects with `clearance-changed` whose message names the chapter.
10. Transient, rate-limited and overloaded errors are retried for purpose `translate` as for any other, up to 4 times.
11. A run paused by `clearance-changed` on a TTY ends with outcome `paused`, prints the sentence above once, and exits 0.

## 4. Knowledge helpers (`src/knowledge/clearance.ts`, new; delete `sendable.ts`)

```ts
/** The learned bundle when its stamp equals `generation`, else null. */
export function currentLearned(workspace: Workspace, generation: number): Learned | null;
/** True when the notes are clean and their summary and terms were built at `generation`. */
export function notesCurrent(notes: ChapterNotes | null, generation: number): boolean;
/** The sentence a command fails with when the bundle is missing or stale. */
export function staleLearned(store: Store): Error;
/** One request through `engine`, answered from `meta` when this exact choice and prompt was answered before. */
export function cachedCall<T>(...): Promise<{ reply: T; costUsd: number }>;
```

`staleLearned` reads `What was learned is out of date: <reason>. Run "tsuzuki learn", then "tsuzuki prepass".` `cachedCall` is learn's current `callFor` moved here and given the choice, the engine, the ledger `rawIndex` and the generation as arguments. Its key stays `learn:reply:<sha256>` over engine, model, effort, thinking, prefix and body. Export `promptHash(choice, prefix, body)` for the prepass to share.

Delete from `shared.ts`: `isRange`, `isCleared`, `joinBasis`, `chapterBasis`. Delete `sendable.ts`. Fix `src/knowledge/index.ts`.

`glossary.ts`: drop `basis` from `TermObservation` and from `buildEntry`, and the `basis: []` reset. No other change to the merge.

## 5. Learn (`src/knowledge/learn.ts`, `src/cli/commands/learn.ts`)

- First two lines of `learnStep` after the holdout is computed: `store.setHoldout(holdoutFrom)`, then `const generation = store.clearance()`. Remove the `setMeta("holdout_raw_from")` in `finish` and the `splitChanged` branch.
- Terms go through `cachedCall` on the cheap choice. Delete `termsKey`, `storedTerms` and `hasTerms`. A group is a job when one of its raw chapters has no notes or its terms prompt has no cached reply. Compute the hash from local text when the jobs are listed.
- `finish`:
  1. `training` is the groups sendable now, read once. Throw when empty.
  2. Observations come from `cachedCall` per training group (cached, so no call).
  3. The base glossary is `currentLearned(workspace, generation)?.glossary`. When that is null, the base is the `manual` entries of whatever `loadLearned()` returns, and the step records that it rebuilt.
  4. `mergeTerms(observations, base, "human")`.
  5. Style call, then voices call, both through `cachedCall` on the translate choice. Voices pick characters from entries with origin `human` or `manual` only.
  6. `measureLengthRatio(training, …)`. The ratio uses the same `training` list as everything else. This is the A21 fix.
  7. `workspace.saveLearned({ glossary, styleGuide, examples, voices, lengthRatio }, generation)`.
- Every request carries `generation`. The content check it runs first (`contentCheck`) takes `generation` too.
- The command prints, after a rebuild from a stale bundle: `The glossary was rebuilt because <reason>. Entries with "origin": "manual" were kept; other hand edits were not.`

Tests (`learn.test.ts`):

12. **A17.** Group `raw 1–2 = human 1`, whose terms reply holds a term T2 found only in raw 2. Learn. Then `align --set raw:1=human:1`, save flagged notes for raw 2, learn again. Assert: a new terms request was made whose body holds raw 1 and not raw 2, no `learn:terms:` meta key exists, the saved glossary has no T2, and T2 is in no request of the second learn or of a following prepass.
13. **A19.** Raw 2 clean, learn (entry E2 only from raw 2's group). Flag raw 2. Reimport raw with new clean text for chapter 2 and let its check pass. Before learn runs again, `currentLearned` is null and `translateStep` throws `staleLearned`. After learn, a new terms request for the group was made, E2 is not in the glossary unless the new reply names it, and no request contains E2's rendering.
14. **A21.** Three training groups with ratios 2, 3 and 9, the third blocked at build. The saved `lengthRatio` is 2.5. Then flag a group after learn: `translateStep` with `retryFlagged` throws `staleLearned` and makes no request.
15. A relearn with a current bundle keeps a hand-locked human entry. A relearn with a stale bundle keeps only `manual` entries from the old file and prints the rebuild sentence.
16. A learn rerun after a flag on a chapter outside training makes zero paid calls (every terms, style and voices reply comes from the cache).
17. Changing `--holdout` raises the counter before the step reads it, and the bundle saved at the end is current.

Keep the existing R1 tests (a check precedes every send, a flagged training chapter appears in no other request).

## 6. Prepass (`src/knowledge/prepass.ts`, `src/cli/commands/prepass.ts`)

- `contentCheck(workspace, engine, runId, generation)`. Its prefix is built once from `currentLearned(workspace, generation)`: the human and manual entries, or an empty glossary when there is no current bundle (learn and `align --verify` call it that way). Each saved notes row gets `generation` and `promptHash`.
- `prepassStep` reads `generation` first and throws `staleLearned` when `currentLearned` is null.
- Before listing jobs, for each chapter in the span whose notes are clean and stale: if `promptHash` of the prompt it would send now equals the row's, save the row again with the new `generation` and make no job. Otherwise it is a job. Chapters without notes are jobs. Flagged and refused notes are never asked again.
- `prepassObservations(store, generation)`: terms of notes that are `notesCurrent` at or after the holdout start.
- `finish`: load the bundle again with `currentLearned`, merge the observations into its glossary with origin `prepass`, `saveLearned({ glossary }, generation)`.

Tests (`prepass.test.ts`):

18. **A18, through the step.** Wrap the fake in `clearanceGate`. Chapter 7's first attempt fails `transient`; during it the test flags a clean training chapter whose term is in the prefix. No second request is sent for chapter 7, the worker rejects with `clearance-changed`, and that term appears in no request sent after the flag.
19. **A22.** A current bundle holds human entry H with alias `甲`, learned from raw 3. Flag raw 3. `prepassStep` throws `staleLearned` and `glossary.json` is untouched. After learn, H is gone. After the prepass finishes, a clean chapter's observation `甲` is its own provisional prepass entry.
20. Restamp: after a flag on a chapter outside training, then learn, a prepass over 20 noted chapters makes zero calls and leaves all 20 rows current. Changing a human rendering in the bundle makes it ask all 20 again.
21. A re-asked chapter that comes back flagged raises the counter and the run pauses.

## 7. Translate and eval (`src/translate/prompt.ts`, `step.ts`, `eval.ts`, `src/cli/commands/translate.ts`, `eval.ts`)

- `prompt.ts`: remove the basis from `buildChapterPrompt`. `summaries` is `ChapterNotes[]`.
- `translateStep`:
  - `const generation = store.clearance()` first. `learned = currentLearned(workspace, generation)`, else throw (`Nothing learned yet` when there are no files, `staleLearned` otherwise).
  - Build the prefix once. Delete `sendableNow`, `prefixNow`, `sameItems`.
  - `needsPrepass` is the pending chapters whose notes are missing, or clean and stale. Reword `warnNeedsPrepass` to "have no current prepass notes".
  - For `eval`, a current row with status `done` or `flagged` and a stale stamp is pending.
  - The worker builds one prompt per chapter and calls `engine.complete` directly for the primary and the fallback. Delete the `retrying` wrapper, the notes re-reads before attempts and before the fallback, and the "blocked meanwhile" branch. Keep the catch that books answered calls in the ledger when a later call throws.
  - Every saved row carries `generation`.
- `contextOf(workspace, rawIndex, generation)`: the tail as today (`isClean` on the previous chapter), summaries from notes that are `notesCurrent`.
- `retryFindingsOf(row, retryFlagged, generation)`: the findings of a flagged row whose `generation` equals the run's.
- `eval.ts`: the judge sees a group only when its raw range is sendable and every row's `generation` equals the run's. The judge request carries `generation`. `writeEvalReport` takes it as an argument from the step.
- `dryRun` uses the same helpers with `store.clearance()`.

Tests (`step.test.ts`, `eval.test.ts`). Rewrite the existing basis tests against the stamp; delete the ones that only tested filtering.

22. **A16.** Chapter 5 is saved flagged with a leftover-CJK finding whose sample the fake copied from chapter 4's tail. A `--retry-flagged` run sends the note and saves row 2, also flagged with that sample. Flag chapter 4. Rebuild (learn, prepass). A second `--retry-flagged` run sends chapter 5 with no "last attempt" section, and the sample is in no request.
23. A minors refusal on chapter N during a run: N's notes are flagged and its row is `blocked`; jobs already answered are saved with the old stamp; every later attempt is rejected by the gate; the run ends `paused`. After learn and prepass, the rerun sends nothing that holds N's text, tail, summary or terms.
24. A refusal on the primary followed by a flag elsewhere: the fallback is not sent, and the primary's call is in the ledger.
25. A chapter whose notes are stale is listed in `needsPrepass` and gets no job.
26. Eval: a stale done row is pending again; with `--judge`, no judge request holds text from a row saved before the counter moved.
27. **A23.** A store wrapper counts reads on a book with 150 training and 450 later chapters. Building the step and translating one chapter makes at most `context.summaries + 10` calls to `getNotes` and `listNotes` together, and exactly one `clearance()` read per engine attempt.

## 8. End to end (`tests/e2e`)

28. init, import, align, learn, prepass, translate with a fake that refuses chapter 33 naming minors. Translate ends paused with the sentence. `status` says out of date. learn and prepass make no paid call. translate resumes and finishes. Across the whole log, chapter 33's text appears in exactly one notes request and one translate request, and nothing derived from it appears after the refusal.
29. A schema 2 fixture folder: translate fails with `staleLearned` before any call; after learn and prepass it runs.

## 9. Docs

`docs/ARCHITECTURE.md`

- Section 3: drop `style-basis.json` and the "carries its basis" notes from the tree. Schema comment says version 3, lists `clearance_generation`, `clearance_reason`, `learned_generation` and `holdout_raw_from` as meta keys, the new columns, no `basis_json`.
- Section 4: learn (terms cached by prompt hash, holdout set at the start, merge base, voices from human and manual entries, length ratio from sendable groups), prepass (needs a current bundle, restamp, finish), translate (jobs need current notes, retry note needs a current row).
- Section 6: `EngineRequest.generation`, the `clearance-changed` kind, retries live in the gate.
- Section 8 or 9: the pause sentence.
- Section 10: replace the long last paragraph from "A chapter can become unsendable after something was derived from it" to the sentence about `align --verify` with the three rules and the bump table from the ADR, and a link to it. Keep the one-sentence rule, the definition of clean notes, and the H7 sentence. Remove the fallback wording about rebuilding context.
- Section 11: eval rows and the judge.

`docs/ACCEPTANCE.md`, "Known limits accepted". Replace the sentence that begins "Derived data (glossary entries…" with:

> Derived data is sent only while its clearance generation is current (ADR 0001). Any clean chapter that is flagged or refused, any reimport that changes text, and any change to the alignment or the holdout makes all of it stale. `translate`, `eval` and `prepass` then stop until `tsuzuki learn` and `tsuzuki prepass` have run again, which replays cached replies. A request the provider already holds when a flag lands cannot be recalled. Eval rows from before a change are translated again. A `--retry-flagged` run after a change goes without the note for rows saved before it. Hand edits to glossary entries not marked `manual` are lost when learn rebuilds a stale bundle.

Update the S13 row: a holdout change now makes notes and eval rows stale.

README: the workflow section gets the pause sentence and the two commands.

## Done when

- `grep -rn "asis" src` finds nothing but unrelated words, and `src/knowledge/sendable.ts` is gone.
- `grep -rn "withRetries\|REBUILT_PURPOSES\|termsKey\|styleBasis" src` finds nothing.
- Tests 1 to 29 exist and pass, each A-numbered one named with its finding id.
- `bun run check` passes.
- `git diff --stat 982951b -- src ':!src/**/*.test.ts'` shows fewer lines added than removed.
