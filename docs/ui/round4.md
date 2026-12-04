# Web UI round 4: GPT-6.2 Astra round 3 (U36 to U50)

Round 3 put five boundaries in place. Astra's next pass found fifteen holes in them. Most were places where a boundary held for one reader but not another, or held at one instant but not across two reads. This round closes them in three packages (runs and money, store and files, the UI) plus the wiring that joins them. The rules in [ADR 0002](../adr/0002-release-and-publish.md) stand and now say what the code does.

## 1. What changed, per finding

- **U36.** A retry after a clearance raise keeps the list of engines that refused a chapter, so a chapter refused by one provider still goes only to the other. It drops the older refusal's text, which may quote context flagged since.
- **U37.** The translate step builds one projection of the rows as a run would leave them after its restamps (`step.project`). `planJudge` and the first-prompt preview read that projection, so an eval whose rows restamp plans the judge calls it really makes and finds the verdicts it saved.
- **U38.** `withdrawUnreleased(workspace)` removes every file the owner can open directly once its text is no longer released. That covers chapter files, the EPUB when `epubState` is invalid, and an eval run's `.md` copy and side files. A record that is not current is rewritten, atomically, down to its numbers (`withdrawEvalRecord`). It runs at the end of every `driveStep` whatever the outcome, at the end of `importSides` and `alignNovel` (so the CLI and the web UI share it), and inside every build. Every builder holds the novel's lock, `tsuzuki export` included, so a late build cannot bring back an EPUB that was just withdrawn.
- **U39.** The import reply carries chapter numbers, not titles. The receipt looks titles up through `releasedChapter` at render time and again on each revision poll, so a chapter blocked after the import loses its title on the open page. The glossary editor closes, draft and all, when a revision reload no longer lists the entry it edits.
- **U40.** `novelRevision` uses `lstat`, so a link in the novel folder reports its own metadata and never its target's.
- **U41.** The plan's revision covers the budget the run starts under (`TranslatePlan.budgetUsd`). A budget changed after the owner confirmed refuses the start. The translate dialog now plans with the typed budget, so its start matches its plan.
- **U42.** The controller hands the finisher a `checkpoint()`. Each paid call in `finish` awaits it first. Once pause or stop is asked for, the call in flight settles, no further call starts, and resume runs `finish` again, which skips the verdicts and learn replies it already saved.
- **U43.** An EPUB manifest names a fan chapter by the sha256 of its title and text, since the file embeds both. A manifest from before reads as invalid.
- **U44.** No error about a learned file quotes it. The glossary edit refuses a broken file with one sentence while the bundle is stale. `readLearned` turns a JSON parse failure into "learned/glossary.json in the novel folder is not valid JSON. Fix it by hand, or run learn again to write it.", so the CLI path is safe too and the UI's own wrapper is gone.
- **U45.** `store.snapshot(fn)` runs `fn` in one SQLite read transaction. `planTranslate`, `bookContents`, `epubState` and every UI view that puts a state next to a text or title read inside one, so a write from another connection cannot mix two states into one answer.
- **U46.** A dead process's lock is reclaimed by renaming it to a unique name and checking the moved file is the one read. Of two reclaimers, one takes the novel and the other gets the busy sentence.
- **U47.** Redo's preview builds its retry note from the projected row, so after a restamp it shows the prompt the run sends first.
- **U48.** The status count of chapters set aside skips stale rows before the translate range. No translate run acts on those, so counting them promised work that never comes.
- **U49.** The library card and the eval report's "chapters left" count only released rows, the same rows translate would not buy again.
- **U50.** A chapter whose notes block it is a local job. It is saved as blocked without a call, costs nothing and reserves nothing against the budget. `TranslatePlan.jobs` counts only provider calls and `blocked` counts these. The CLI dry run and the start dialogs say how many chapters are sent, how many are recorded as blocked at no cost, and the budget the run starts under.

## 2. Known limits

- **`readInside` TOCTOU.** It resolves the real path and then opens it. A folder on that path swapped for a link between the two steps could still redirect the read. Under the local, single-user threat model only the owner can do that. Unchanged from round 3.
- **The three-way lock instant.** Lock reclaim is safe between two reclaimers. If a third command creates a fresh lock in the instant after a reclaimer moved a live lock aside and before it links that lock back, the link back fails and the live lock is lost. The window is a rename and a link long, and needs three commands started on one novel at once.
- **Build is refused, not queued.** While a run, another task or a terminal command holds the novel, the Export page turns Build off and says why. A press that still meets a held lock is refused with the holder's sentence. The owner presses again once the novel is free. A translate run rebuilds the EPUB itself as it goes, so the common case needs no press.

## 3. As built

Where the build departs from what the packages were asked for:

- **Withdrawal at run end is a warning on failure.** `driveStep` runs `withdrawUnreleased` in its `finally` after `endRun`. If the withdrawal itself throws, the run reports it through `warn` and keeps its own outcome or error, so a filesystem error never hides why the run ended.
- **Import and align withdraw on failure too.** Both wrap their work in `try`/`finally`. A failed import has replaced nothing, so the withdrawal finds nothing new, but an align that saved and then failed while verifying has changed pairings.
- **A withdrawn eval record is its own shape.** `{ withdrawn: true, generation, facts, chapters }`, where `chapters` hold numbers only and `generation` is null for a round-2 stamp. `releasedEvalRun` reads it as not current, with the older-Tsuzuki reason for a round-2 stamp. An unparseable record is left alone: Tsuzuki never writes one, and it shows nothing.
- **The translate dialog's budget line comes from the plan.** With a budget it reads "The run pauses when this novel's spend reaches the budget of $X." The reader's Redo dialog and the eval dialog use the plan's budget once it has arrived. Redo can start a plan whose only chapters are recorded as blocked.
- **`LEARNED_UNREADABLE` is deleted.** The store's sentence names the file and says what to do, which fits both the terminal and the page.
- **`ProjectedRow` stays private** to `src/translate`, since nothing outside reads it.
- **The e2e lock test stops its own run.** `tests/e2e/runs.test.ts` now expects a bare `export` during a run to exit 1. Its slow engine fails with a pausing error once the test's `finally` sets a flag, and the `finally` awaits the run, so one failed expectation no longer leaves a run writing into a removed folder and breaking the tests after it with SQLite I/O errors.
