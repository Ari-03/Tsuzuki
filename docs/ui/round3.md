# Web UI round 3: plan for Astra U-round 2 (U20 to U35)

Round 2 fixed nineteen findings one at a time and the review found sixteen more. Most of them are the same three mistakes in new places: text read without asking whether it may be shown, a file opened without asking where it really is, and a derived thing judged current by one number that does not cover it. This round does not patch the sixteen sites. It adds five boundaries, moves every caller behind them, and deletes the code that made each caller decide for itself.

The design decisions are in [ADR 0002](../adr/0002-release-and-publish.md). This file is the build plan. Owner decisions A28, H7, A5, A10 and PROBE6 stand and nothing here touches them.

## 1. The boundaries

### B1. Release: one read for text that may be shown

Today `currentTranslation` means "latest row" and every caller adds its own checks, or forgets to. The store gets reads that answer the real question, and the old name goes away so each call site has to choose.

| Read | Returns | For |
|---|---|---|
| `store.releasedTranslation(rawIndex, purpose)` | The latest row, only when its `generation` equals the counter and the chapter is not blocked | The reader, the chapter files, the EPUB, the eval report, its stamp and side files |
| `store.releasedChapter(side, index)` | Raw: the chapter unless its notes block it. Human: the chapter only when it lies in an aligned pair whose raw chapters all have clean notes (H7) | Every title and text shown or exported, the import receipt |
| `store.translationInfo(rawIndex, purpose)`, `listTranslations` | The latest row without text, with `id` and `released` | Tables, counts, states |
| `store.latestTranslation(rawIndex, purpose)` | The latest row, stale or not | Bookkeeping in the translate step only: pending, route, `refusedBy` |
| `releasedLearned(workspace)` in `src/app/release.ts` | The bundle when current; otherwise only the `manual` entries, plus how many are hidden | The glossary page and the glossary edit |
| `releasedEvalRun(workspace, runId)` in `src/translate/eval-stamp.ts` | The published report when its generation is current; otherwise its numbers alone | The eval page and the reader's eval column |

A translate row that is not released and has text is **stale**. Stale rows are pending work for translate (they were already for eval). Before listing jobs, the translate step restamps for free every stale row whose prompt, built now from data that is current now, has the hash the row was saved with (`translations.prompt_hash`, ADR 0002). Only rows whose prompt really changed are bought again, and the start dialog says how many before the owner confirms.

Closes:

- **U20.** The reader, both Markdown writers, the EPUB and cleanup read `releasedTranslation`. Stale rows are pending. The restamp keeps a flag from re-buying the book.
- **U22.** `writeEvalReport` builds rows, findings, the stamp and side files from `releasedTranslation`. The separate "is every row current" bookkeeping is deleted, since a row that is not released is not there.
- **U21, second half.** The EPUB takes fan chapters from `releasedChapter("human", i)`. No alignment means no released fan chapter, so a reimport that drops the alignment empties the allowlist, not the denylist.
- **U24.** The import receipt takes its two titles from `releasedChapter`. A withheld title is null and the page prints the count alone.
- **U29, first half.** The glossary edit checks against `releasedLearned`. A clash with a hidden entry gets one sentence that names nothing from it.
- **U31.** The clearance card is open while something is still set aside: the bundle is stale, clean notes are old, a stale row exists, or no translate run has started since the raise. The store records the last (see schema). The run-history guess is deleted.

A boundary test (`tests/boundaries/release.test.ts`) fails when `latestTranslation(` appears outside `src/translate/step.ts`, `src/app/runs.ts` and the store, or when `getChapter(` appears under `ui/src/` or in `src/app/export.ts`.

### B2. Contained open: one way to read a file in a novel folder

`readInside(folder, path)` in `src/core/fs.ts` resolves the path with `realpath`, refuses it unless the real path stays inside the real folder, and reads the resolved path, so a link swapped after the check cannot redirect the read. It returns null for a missing file and throws a plain sentence for a link that leads out. `staysInside` moves there from `ui/src/server/library.ts`, so there is one implementation.

Every read of a file Tsuzuki keeps goes through it: the five learned files in `loadLearned`, the glossary edit, the eval stamp, the EPUB bytes. The check is in the loader both the pages and the prompt builders use, so no caller can skip it.

`loadLearned` also reads the bundle's stamp before and after the files. The stamp becomes `"<generation> <nonce>"`, with a new nonce per `saveLearned`. The bundle is current only when both reads return the same stamped value, so a rebuild that overlaps the read, at the same generation or another, makes it read as stale.

Closes **U23** and **U29, second half**.

A boundary test (`tests/boundaries/files.test.ts`) fails when `readFileSync`, `readFile(` or `Bun.file(` appears in `src/store/workspace.ts`, `src/translate/eval-stamp.ts` or `ui/src/server/` (uploads and the static file route excepted, by name).

### B3. Publish: content and its record are one unit

A published thing is valid only when its bytes and its record belong together. Two shapes, by whether the content can live inside the record.

- **Eval report.** `eval/report-<runId>.json` holds the generation, the report's markdown, its cost numbers and each chapter. One atomic file write. The UI reads only this file. `report-<runId>.md` and the side files stay as copies for reading in an editor.
- **EPUB.** The record is a manifest in `meta.epub_build:<path>`: the sha256 of the file, the choice it was built with, the counts, and every item of text it holds (`{ raw, row }` for a machine chapter, `{ human, sha256 }` for a fan chapter). The manifest is written first, the file renamed into place second.

`epubState(workspace)` is the one read. It loads the bytes once through `readInside`, and the file is **valid** when their sha256 is the manifest's and every item is still released: `releasedTranslation(raw)?.id === row` and `releasedChapter("human", i)?.sha256 === sha256`. It is **up to date** when the items also equal what a build would hold now (`bookContents`). The download route serves the bytes that were hashed.

The generation is no longer in the EPUB's record. It is implied: a flag makes every row unreleased, so every EPUB is invalid at once, and one whose rows were all restamped is valid again without a rebuild.

Closes:

- **U21, first half.** A first block does not raise the generation, but `releasedChapter` for the pair's fan chapter is null from that moment, so the item check fails and the download is refused.
- **U27, and the build-during-translate partial.** Two builds that overlap, in one process or several, end with a file and a manifest from different builds at worst. Their hashes differ, the file is invalid, and the page says to build again. Nothing has to serialize builds, so the in-process queue and the "not while translate runs" refusal are deleted. *Superseded in round 4:* withdrawal (U38) needs every build under the novel's lock, so builds are serialized after all; see [round4.md](round4.md).
- **U22**, the atomic half: a report and its stamp can no longer be two files from two writes.

### B4. Run end: the clearance check sits where a run can end

`driveStep`'s finisher compares the counter with the step's generation before `finish` and after it, not only when `finish` throws. `assertClearance(store, generation)` in `src/knowledge/clearance.ts` throws `clearance-changed`; `writeEvalReport` calls it after every judge response and once more before it publishes. A pausing engine error from `finish` (credit, spend limit, auth) becomes a pause reason, so resume runs `finish` again. `RunSnapshot` gains `finishing`, which the controller sets, so the CLI's `s` and the UI's Stop both ask before cutting off a paid finisher.

Closes **U25** and **U26**.

### B5. Revision: what the owner confirmed, and what the page last saw

- **Plan revision.** `planTranslate` returns `revision`, the sha256 of the plan it returns (jobs, estimates, restamp and retranslate counts, judge plan, first prompt) and the generation. The start request for translate and eval carries the revision the dialog showed as `confirmed`. Under the novel's lock, `prepareRun` plans again and throws `PlanChanged` when the revisions differ. Nothing has to track which inputs feed a plan: if what would be sent or what it would cost changed, the hash changed.
- **Novel revision.** `novelRevision(dir)` in `src/store/workspace.ts` is a string built from `stat` of the database, its WAL, `tsuzuki.json`, the learned files and the lock. It opens no database. The layout polls it every 3 seconds while the tab is visible and when it becomes visible, and reloads page data when it changed. It is also part of the plan's cache key in the dialog, so an open plan is fetched again when anything in the novel moved.

Closes **U28** and **U32**. The 5-second reload loop while a terminal command holds the lock is deleted: each saved chapter changes the WAL, so the poll covers it.

### Small fixes that need no boundary

- **U30.** `planJudge` and `writeEvalReport` iterate one function, `judgeGroups`, which yields each held-out group as `not-sendable`, `incomplete`, `ready` (with its body) or `fresh`. The plan cannot count a group the report would skip. `JudgePlan` gains `groups: { eligible, scored }` so the dialog can tell "no group can be scored yet" from "all already scored".
- **U33.** The run card is keyed by run id, so its Stop confirmation cannot outlive its run.
- **U34.** The reader's keyboard pager and the translation tab keep the `purpose` and `run` search parameters.
- **U35.** `usd(value, estimate)` loses its default, so every call says whether the amount is estimated. `JobResult` gains `costIsEstimate`, which the job feed shows. The eval budget line takes `hasEstimate`. The eval report's costs come from the published record, which carries the flag.

## 2. Schema and format changes

**Schema 5** (`src/store/db.ts`). The upgrade from 4 adds one column and raises nothing.

| Change | Why |
|---|---|
| `translations.prompt_hash TEXT` | `refusalKey` (sha256 of prefix and body) of the request that produced the saved text. NULL on rows saved before schema 5 and on rows without text |
| `meta.clearance_raised_run` (reserved, written only by `bump`) | The highest run id when the counter was last raised, for the clearance card (U31) |
| `meta.learned_generation` value is `"<generation> <nonce>"` | Tells two saves at one generation apart (U29). A bare number from schema 4 still reads as that generation |
| `meta.epub_build:<path>` holds `{ sha256, withHuman, counts, items }` | The EPUB manifest (B3). An older value reads as no manifest, so the file is invalid until the next build, which is free |
| `eval/report-<runId>.json` holds `{ generation, markdown, facts, chapters }` | The published report (B3). An older stamp reads as missing, so that report shows as made by an older Tsuzuki |

Existing translation rows keep their generation, so they stay released after the upgrade. They have no `prompt_hash`, so the next raise makes them stale without a restamp, and they are translated again. No owner book has been translated yet, so this costs nothing in practice; it is listed under owner decisions all the same.

**Contract files** (`src/core/`). Package P1 applies these first, exactly as written, so the other packages compile against them.

```ts
// store.ts
export type TranslationInfo = Pick<Translation, /* as today */> & {
	/** Row id. Names this exact row in an EPUB manifest. */
	id: number;
	/** True when its text may be shown: built at the current generation, chapter not blocked. */
	released: boolean;
};
export type SavedTranslation = Translation & { id: number };

interface Store {
	// currentTranslation is removed.
	/** The latest row, stale or not. Bookkeeping only; its text is never shown, exported or scored. */
	latestTranslation(rawIndex: number, purpose: Translation["purpose"]): SavedTranslation | null;
	/** The latest row when it is released, else null. The only read of translation text. */
	releasedTranslation(rawIndex: number, purpose: Translation["purpose"]): SavedTranslation | null;
	/** The latest row without its text. */
	translationInfo(rawIndex: number, purpose: Translation["purpose"]): TranslationInfo | null;
	/** Raises a stale `done` or `flagged` row to the store's current generation when `promptHash` is the row's. True when it did. */
	restampTranslation(rawIndex: number, purpose: Translation["purpose"], promptHash: string): boolean;
	/** A chapter whose title and text may be shown (raw: not blocked; human: in a pair whose raw chapters all have clean notes). */
	releasedChapter(side: Side, index: number): Chapter | null;
	/** The highest run id when the generation was last raised. Null before the first raise. */
	clearanceRaisedAfterRun(): number | null;
}

// types.ts
// Translation gains: promptHash: string | null

// fs.ts
export function staysInside(folder: string, path: string): boolean;
/** The file's bytes, null when nothing is there. Throws a plain sentence for a link that leads out of `folder`. */
export function readInside(folder: string, path: string): Buffer | null;

// run.ts
// JobResult gains: costIsEstimate: boolean
// RunSnapshot gains: finishing: boolean
```

**App layer signatures** the packages share.

```ts
// src/app/export.ts (P1)
export type EpubItem = { raw: number; row: number } | { human: number; sha256: string };
export type EpubManifest = { sha256: string; withHuman: boolean; counts: EpubCounts; items: EpubItem[] };
export type EpubState =
	| { kind: "none" }
	| { kind: "invalid" }
	| { kind: "valid"; upToDate: boolean; name: string; bytes: Uint8Array; manifest: EpubManifest };
export function epubState(workspace: Workspace, path?: string): EpubState;
/** Writes raw chapter `rawIndex`'s file from its released row, or deletes the file when there is none. */
export function writeChapterOutput(workspace: Workspace, rawIndex: number): Promise<void>;

// src/app/release.ts (P1)
export function releasedLearned(workspace: Workspace): {
	exists: boolean; current: boolean; reason: string | null;
	glossary: GlossaryEntry[]; hidden: number;
	styleGuide: string; voices: VoiceSheet[]; examples: ExamplePassage[];
};

// src/store/workspace.ts (P1)
export function novelRevision(dir: string): string;

// src/app/novel.ts (P1)
// SideImport.first and .last become string | null

// src/app/runs.ts (P2)
// TranslatePlan gains: revision: string; restamped: number; retranslated: number
// RunRequest translate and eval gain: confirmed?: string
export class PlanChanged extends Error {}

// src/translate/eval-stamp.ts (P2)
export type EvalFacts = { chapters: number; models: string | null; measuredUsd: number; perChapterUsd: number | null;
	per1kUsd: number | null; cacheShare: number | null; leftChapters: number; projectedUsd: number | null; hasEstimate: boolean };
export type PublishedEval = { generation: number; markdown: string; facts: EvalFacts; chapters: SavedEvalChapter[] };
export function releasedEvalRun(workspace: Workspace, runId: number):
	| { current: true; report: PublishedEval }
	| { current: false; reason: string; facts: EvalFacts | null; chapters: Omit<SavedEvalChapter, "text" | "problems" | "warnings">[] }
	| null;

// src/knowledge/clearance.ts (P2)
export function assertClearance(store: Store, generation: number): void;
```

## 3. What gets deleted

- `Store.currentTranslation`, replaced by the reads in B1.
- `src/app/export.ts`: `EpubBuild.generation`, `epubBuild`, `epubCurrent`, the `blockedBy` checks that release now does, the worker-independent cleanup loop's own status test.
- `src/translate/step.ts`: the worker's direct `writeChapterFile` call (it calls `writeChapterOutput`), and the eval-only "built at another generation" clause in `isPending` (stale is now one rule for both purposes).
- `src/translate/eval.ts`: the `current` flag, both `generation !==` comparisons on rows, and the duplicated group walk in `planJudge`.
- `src/translate/eval-stamp.ts`: `clearEvalStamp`, `writeEvalStamp`, `savedEvalRun` (one `publishEval` and one `releasedEvalRun` replace them).
- `ui/src/server/library.ts`: `staysInside` and `evalStamp`.
- `ui/src/server/views.ts`: `epubCurrency`, `lastSavedAt`, `inNovel`, `numbersOnly`, the `awaitingTranslate` and `lastOf` run-history guess, the `readFileSync` of the report.
- `ui/src/server/chapters.ts`: `blockedAt`, `savedEvalView`'s own stamp check.
- `ui/src/server/tasks.ts`: `oneBuildAtATime`, `globalThis.tsuzukiEpubBuilds`, the translate check in `buildEpub`.
- `ui/src/server/glossary.ts`: `bundleCurrent`, its own `staysInside` check and `readFileSync`.
- `ui/src/shared/words-export.ts`: `BUILD_DURING_TRANSLATE` and `buildBlockText`.
- `ui/src/shared/eval-report.ts`: `reportFacts`, `costCells`, `costSection`'s use for parsing, `dollars`, `leadingNumber`. The numbers arrive as data.
- `ui/src/routes/n/$novel/route.tsx`: `LOCK_REFRESH_MS` and its interval, `lockStamp`.
- `ui/src/api/novel.ts`: `getLock`, replaced by `getRevision`.
- `ui/src/shared/words.ts`: the default of `usd`'s second parameter, and `isFinishing`'s inference from counts.

## 4. Work packages

Four packages with disjoint files. They are built in parallel against section 2 and merged in order P1, P2, P3, P4. A test that needs another package's code is written anyway and goes green at the merge. Every package ends with `bun run check` green; P3 and P4 also with `bun run check:e2e`.

Shared files and their one owner:

| File | Owner | Others |
|---|---|---|
| `src/core/store.ts`, `types.ts`, `fs.ts`, `run.ts` | P1, applied first from section 2 | read only |
| `src/app/index.ts` (barrel) | P1 | P2 names its new exports to P1: `PlanChanged`, `releasedEvalRun`, `PublishedEval`, `EvalFacts`, `assertClearance` |
| `src/translate/index.ts`, `src/knowledge/index.ts` | P2 | read only |
| `ui/src/api/schemas.ts` | P3 | read only |
| `ui/src/shared/events.ts`, `imports.ts` and every `words*.ts` | P4 | P3 imports types and sentences; it asks P4 for a new sentence by name (list below) |
| `tests/e2e/helpers.ts` | P2 | read only |
| `docs/**` | architect | nobody |

### P1. Store, release and publish

Files: `src/core/*` (contract edits only), `src/store/db.ts`, `src/store/workspace.ts`, `src/store/index.ts`, `src/app/export.ts`, `src/app/release.ts` (new), `src/app/novel.ts`, `src/app/status.ts`, `src/app/index.ts`, `src/ingest/output.ts`, `src/cli/commands/export.ts`, `import.ts`, `status.ts`, `tests/boundaries/` (new), and their tests.

Closes: U20 (store reads, schema), U21, U23, U24 (receipt data), U27, U29 (stamp), U31 (marker).

Work:

1. Contract edits and schema 5. `releasedTranslation`, `translationInfo`, `listTranslations.released` share one SQL predicate. `restampTranslation` updates only a current `done` or `flagged` row whose `prompt_hash` matches, to the store's own counter. `bump` writes `clearance_raised_run`. `setMeta` refuses the new reserved key.
2. `releasedChapter`. Human: one query over `alignment` and `chapter_notes`.
3. `readInside` and `staysInside` in `src/core/fs.ts`. `loadLearned` reads every file through `readInside` and the stamp twice. `saveLearned` writes `"<generation> <nonce>"`.
4. `novelRevision`.
5. `bookContents(workspace, withHuman)`: the book as a list of chapters and items, from release reads only. `exportBook` renders it, writes the manifest, then renames. `epubState`. `writeChapterOutput`. Cleanup deletes every chapter file without a released `done` or `flagged` row.
6. `releasedLearned`.
7. `importSides` returns titles through `releasedChapter`. `statusReport` counts only released rows as done or flagged and reports the rest as `setAside` (they are also pending). The CLI prints "N translated chapters are set aside until translate runs again."

Failing-first tests:

- A done row at generation 3 with the counter at 4: `releasedTranslation` is null, `latestTranslation` returns it, `translationInfo().released` is false.
- `restampTranslation` with the row's hash makes it released; with another hash it does not; a `refused` row is never restamped.
- `releasedChapter("human", 9)`: null with no alignment, null while raw 9 has no notes, the chapter once raw 9 is clean, null again after raw 9 is flagged on its first check (no generation raise).
- `loadLearned` with `learned/glossary.json`, then each of the other four files, as a link to a file outside the folder: throws, and the outside text is in no return value. (U23)
- `loadLearned` with a `saveLearned` at the same generation between its two stamp reads (a store wrapper that saves on the first `getMeta`): `generation` is null. (U29)
- Export, then first-block raw 9 without a raise: `epubState` is `invalid`. (U21)
- Export with fan chapters, then clear the alignment: a new build holds no fan chapter and `epubState` of the old file is `invalid`. (U21)
- Two `exportBook` calls with different contents interleaved so one's manifest and the other's file remain (a fake `rename` hook): `epubState` is `invalid`. A crash between manifest and rename: `invalid`. (U27)
- Flag raises the generation: `epubState` is `invalid`; restamp every row: `valid` again with the same file.
- A drained job saved under an old generation: `writeChapterOutput` writes no file and removes an existing one. (U20)
- `importSides` on a book whose first raw chapter's text is in `blocked_texts`: `first` is null. (U24)
- `releasedLearned` on a stale bundle: only `manual` entries, `hidden` counts the rest.
- Schema 4 to 5: rows keep their generation; `prompt_hash` is NULL; the counter is unchanged.
- Both boundary tests.

### P2. Runs: translate, eval, drive

Files: `src/translate/*`, `src/knowledge/*`, `src/app/drive.ts`, `src/app/runs.ts`, `src/run/controller.ts`, `src/cli/controls.ts`, `src/cli/run-step.ts`, `src/cli/status-line.ts`, `src/cli/commands/translate.ts`, `eval.ts`, `tests/e2e/*`, and their tests.

Closes: U20 (stale is pending, restamp), U22, U25, U26, U28 (plan revision, check under the lock), U30, U35 (`costIsEstimate` on jobs).

Work:

1. The worker saves `promptHash: refusalKey(request)` with every `done` and `flagged` row and calls `writeChapterOutput` instead of writing the file.
2. `translateStep`: a `done` or `flagged` row that is not released is stale. For each stale row with current notes, build the prompt as the worker would, without a retry note, and compare hashes. A real run restamps the matches before listing jobs; a plan only counts them (`restamped`). The rest are pending (`retranslated`). A row saved with a retry note never matches and is translated again.
3. `writeEvalReport` and `planJudge` over `judgeGroups`, rows from `releasedTranslation`. `assertClearance` after each judge response and before publishing. `publishEval` writes the one JSON file, then the `.md` and side-file copies. `releasedEvalRun` reads it through `readInside`.
4. `driveStep`: check after `finish`; a pausing `EngineError` from `finish` returns `{ kind: "engine", ... }`. The controller sets `snapshot.finishing`. `attachControls` asks for the second `s` when `finishing` is true.
5. `planTranslate` computes `revision`. `prepareRun` plans again when `confirmed` is given and throws `PlanChanged`: "What this run would send has changed since you confirmed it. Look at the numbers again, then start."
6. Learn, prepass and translate workers return `costIsEstimate`. `renderReport` marks estimated costs with `~`.

Failing-first tests:

- Translate ten chapters, flag chapter 4 through a scripted minors refusal, run learn and prepass, plan: chapters 5 to 7 (which carried 4's tail or summary) are `retranslated`, the rest `restamped`, and the run makes exactly those calls. (U20, cost)
- The same with a changed prefix (a manual glossary entry in the core): every chapter is `retranslated`, none restamped.
- An eval after a flag with one row left stale (its job fails): the stamp, the findings, the report rows and the side files hold nothing of that row. (U22)
- A minors refusal on the last judge call: the run ends `paused` for `clearance-changed`, and no report file exists. (U25)
- A minors refusal on a judge call in the middle: no later judge call is made, and nothing is published. (U25)
- A `finish` that resolves after the counter moved (a step whose `finish` bumps it through `saveNotes`): `paused`, not `finished`. (U25)
- `credit-exhausted` and `auth` thrown in `finish`: the run is `paused` with that reason, resume runs `finish` again and the run finishes. (U26)
- CLI controls: `s` while `snapshot.finishing` asks; the second `s` stops. (U26)
- `planJudge` on a two-chapter group whose last chapter has no row and is not being translated: zero calls, as the report makes. A property test over fixtures: `planJudge(...).calls` equals the judge calls `writeEvalReport` makes. (U30)
- `prepareRun` with a `confirmed` revision taken before a flag: `PlanChanged`, no run row written. With the revision of the plan as it is now: starts. (U28)
- A job saved from an estimated-price result reports `costIsEstimate: true` through `onJob`. (U35)

### P3. UI server

Files: `ui/src/server/**`, `ui/src/api/**`, `ui/src/routes/api/**`, `ui/server.ts`.

Closes: U20, U21, U22 (display), U23 (one `staysInside`), U24, U27 (download), U28 (start), U29 (edit error), U31 (card), U32 (`getRevision`).

Work:

1. `chapters.ts`: text only from `releasedTranslation` and `releasedChapter`; states from `translationInfo`. A stale row gives state `stale` with no machine text. The fan column comes from `releasedChapter("human", i)` for each chapter of the pair, and is withheld when any is null. The eval column comes from `releasedEvalRun`.
2. `views.ts`: `exportView`, the pipeline's export step and `epubDownload` over `epubState`; the route serves `state.bytes`. `learnedView` is `releasedLearned`. `evalReport` is `releasedEvalRun`. The clearance card rule from B1.
3. `glossary.ts`: reads through `readInside`, checks against `releasedLearned`; a clash with a hidden entry throws `GLOSSARY_REFUSALS.hiddenClash`.
4. `tasks.ts`: `buildEpub` without the queue and the translate check. The import reply carries nullable titles.
5. `api/runs.ts`: `startRun` requires `confirmed` for translate and eval. `api/novel.ts`: `getRevision` returns `{ lock, revision }` without opening the database.
6. `library.ts`: imports `staysInside` from `src/core/fs.ts`.

Sentences P3 needs from P4: `GLOSSARY_REFUSALS.hiddenClash`, `staleChapterText`, `fanWithheldText` (two reasons: blocked, not checked yet), `epubInvalidText`, `planChangedText`.

Failing-first tests:

- `chapterView` after a flag: state `stale`, and the JSON holds no machine text for any purpose. `chapterRows` shows those rows as stale and counts them pending. (U20)
- `epubDownload` after a first block of a raw chapter whose fan chapter is in the file: 409. After a reimport that cleared the alignment: 409. (U21)
- The download route with a file swapped under an unchanged manifest: 409, and no byte of the swapped file is served. (U27)
- `evalReport` and the reader's eval column for a run whose stamp is older than the counter: numbers only, no text. (U22)
- `learnedView` and `checkGlossaryChange` with a learned file linked out of the novel: a refusal sentence, none of the outside text in the reply. (U23)
- The upload reply for a book whose last chapter is blocked: `last` is null. (U24)
- `saveGlossaryEntry` adding a source that a hidden stale entry lists as an alias: the error does not contain that entry's source or rendering. (U29)
- `pipelineView` after flag, learn, prepass and a `translate --limit 1` run that finished while stale rows remain: `clearance` is not null. With no stale rows and no translate run since the raise: not null. After a translate run since the raise and no stale rows: null. (U31)
- `startRun` with a stale `confirmed`: rejects with the `PlanChanged` sentence, the lock is released, no run row. (U28)
- `getRevision` changes after a store write made through another process's connection that took and released the lock in between. (U32)

### P4. UI client

Files: `ui/src/components/**`, `ui/src/routes/**` except `routes/api/**`, `ui/src/shared/**`, `ui/e2e/**`.

Closes: U28 (dialog), U32 (poll), U33, U34, U35, and the wording for U20, U21, U24, U30, U31.

Work:

1. `start-dialogs.tsx`: the plan key is novel, request and novel revision. Start sends `confirmed: plan.revision`. On `PlanChanged` the dialog shows the sentence and plans again. The summary shows "N chapters are kept as they are" and "M are translated again" from `restamped` and `retranslated`.
2. `route.tsx`: poll `getRevision`; invalidate on change and on `visibilitychange`.
3. `run-panel.tsx`: `<RunCard key={run.runId}>`. Stop asks when `snapshot.finishing`.
4. `chapters/$index.tsx`: the pager and the tabs pass the current search through.
5. `words*.ts`: `usd(value, estimate)` with no default and every call site fixed; the job feed, the eval budget line and the eval cost facts show `~`. New sentences listed under P3. `judgePlanText` tells "no group can be scored yet" from "already scored". `importResultText` prints the count alone when a title is null. The export page says "Build it again" for an invalid file and no longer mentions translate.
6. `eval.tsx`: facts from the published record; `reportBody` only strips the title.

Failing-first tests:

- `words.test.ts`: every sentence above; `usd` without a second argument does not type-check (a `// @ts-expect-error` line).
- Browser: open the translate dialog, flag a chapter from a second connection, press Start: the run does not start, the dialog shows the sentence, and the numbers change. (U28)
- Browser: run a CLI `align --set` that finishes inside one poll interval: the alignment page shows it within two intervals. Hide the tab, change the novel, show the tab: it reloads at once. (U32)
- Browser: open the Stop confirmation on run 1, let it end, start run 2, confirm: run 2 keeps running. (U33)
- Browser: on `?purpose=eval&run=9`, press the right arrow and then the Translation tab and back: the URL keeps `purpose` and `run`. (U34)
- Browser: with the fake engine set to estimated prices, the job feed, the eval budget line and the eval cost facts each show `~`. (U35)
- Browser: after a scripted minors refusal, the reader shows no machine text for a chapter translated before it, Download is hidden, and after the three steps both are back without a second paid call for unchanged chapters. (U20, U21)

## 5. For the owner

1. **A changed pairing or holdout re-buys translated chapters.** Any raise makes translations stale. After a flag almost all of them restamp for free. After an alignment or holdout change, learn builds a different bundle, the prefix changes, and no row restamps: every translated chapter is bought again. That is what the stamp rule says, and the dialog shows the count and cost before anything is spent. If that is too strict for a pairing fix, the alternative is to treat a prefix-only change as cosmetic, which the ADR's argument does not cover.
2. **Fan chapters show only once their raw pair is checked.** The reader's fan column and the EPUB's fan chapters need clean notes on every raw chapter of the pair. Before learn has run, the reader shows the raw text and "the fan translation shows once this chapter is checked". The import receipt shows fan titles only on a later reimport, never on the first.
3. **After a flag, `out/` is emptied until translate runs again.** The run-end export finds no released row, so it removes the chapter files and the EPUB. They come back, mostly without cost, at the next translate.
4. **Rows saved before this round have no prompt hash.** They are translated again after the next raise. No real book has been translated yet.
5. **Overlapping EPUB builds are detected, not prevented.** The loser is an invalid file and a "build it again" line. Preventing them would need a second lock that a bare `export` takes, which today takes none. *Superseded in round 4:* every build, a bare `export` included, now takes the novel's lock ([round4.md](round4.md)).

## 6. As built

Where the build departs from the plan above:

- **The minors test keeps `[4, 6, 7]`.** In `src/translate/step.test.ts` the older test that flags chapter 5 still expects chapters 4, 6 and 7 to be sent after the rebuild. Chapter 4's stale row is not restamped, because the core glossary in its prefix held 玄冰剑, a term only chapter 5 supplied, so the rebuilt prefix differs (the case in ADR 0002). Chapters 6 and 7 were never translated. The new test the plan asks for (chapters 4 to 13 translated, then 4 flagged: 5 to 7 are translated again and 8 to 13 restamped) sits beside it.
- **`assertClearance(store, generation, engine)`** also takes the engine whose work it checks, because `EngineError` names one.
- **`translateStep` takes `planOnly`.** `planTranslate` sets it so a plan counts restamps without writing them. A real run restamps before it lists jobs.
- **The clearance card's last rule applies only once translation has begun.** "No translate run since the raise" opens the card only when a translate run started before the raise. A raise before any translation, such as a novel's first alignment, opens no card.
- **The revision poll also compares `lock.alive`.** The layout reloads when the revision changed or when the lock was taken or released, so a lock banner never outlives its command.
- **`writeChapterOutput` lives in `src/translate/output.ts`**, not `src/app/export.ts`, so the translate worker imports nothing from `src/app` (that import made a cycle). The heading-to-title rule both writers use is `chapterTitle` in `src/ingest/output.ts`.
- **The eval page shows each cost number once.** `reportBody` drops the title, the opening line and the report's own `## Cost` section. The facts strip shows those numbers from the published record. The `.md` copy keeps the section for reading in an editor.
- **A refused row stays refused after a raise.** It has no text, and translate sends it again only with `--retry-refused`, so the chapter table and the reader show it as `refused`, as `tsuzuki status` counts it, not `stale`. `TranslationInfo` gains `refusedBy` (engine ids only) so the reader can name who refused without reading the row. For a row saved before the raise it leaves out what the provider said (`detail` is empty), since that may quote the chapter.
- **Sentences live in one place.** The glossary edit's hidden-clash refusal and the EPUB download's refusal come from `GLOSSARY_REFUSALS.hiddenClash` and `epubInvalidText` in `ui/src/shared/`.
