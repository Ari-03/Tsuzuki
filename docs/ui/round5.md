# Web UI round 5: Astra U51 to U61, and Fable's review

Astra's fourth pass (U51 to U61) found places where cleanup could delete a file Tsuzuki never wrote, where a pause or the budget did not reach every paid attempt, and where a read mixed two states. Fable's independent review ([fable-review.md](fable-review.md)) found what the owner is not told before or while money is spent. This round answers both in three packages (files and cleanup, runs and money, the UI) and an integration pass that closed the gaps they left. The rules in [ADR 0002](../adr/0002-release-and-publish.md) stand.

## 1. What changed, per finding

### Astra

- **U51.** Cleanup deletes only paths recorded in the new `managed_files` table (schema 6), one regular file at a time by `lstat`, and only when the file's real folder stays inside the novel. It never follows a link and never deletes a folder, so a side folder or `out/chapters/` that is a link loses nothing behind it.
- **U52.** The owner's files in `eval/`, in a run's folder or in a numbered one, stay. A rewritten report deletes only the side files it recorded and no longer writes.
- **U53.** Every EPUB a build wrote is recorded, so one built under an earlier title, or at an `--epub` path inside the novel, is withdrawn with the rest. A staging file left by a build that crashed before its rename is recorded too, and withdrawn.
- **U54.** A stale eval record whose rewrite fails is deleted rather than left holding its text. When it can be neither rewritten nor deleted, withdrawal throws, naming the file.
- **U55.** A view reads the learned files once, outside its snapshot (`withLearnedRead`), and the rest inside it. Inside a snapshot both stamp checks saw the frozen stamp while the files were live, so a learn save in progress could pass as current.
- **U56.** Each glossary entry carries an `entryVersion`. The edit dialog sends it back, and a save whose entry Learn rebuilt since is refused and writes nothing. An open dialog whose entry was rebuilt shows the rebuilt term and says why.
- **U57.** The run controller's `dispatch` hook is awaited by the clearance gate before every physical attempt: jobs, finishing calls, retries and fallbacks. It holds the attempt while the run is paused or draining, drops it on stop with nothing sent, and holds one the live budget cannot cover. The clearance checks run after the hook, so a raise during a hold sends nothing. The old `checkpoint()` of `finish` is gone.
- **U58.** Every settled judge verdict is saved under its prompt's hash, a reply that is not a verdict included (as failed), so a resumed eval or a rerun with the same prompt reads it from the cache and never pays for it again.
- **U59.** Each translate job carries its route (primary or fallback, and which model), and the plan's revision covers it. A refused chapter's plan is priced on its fallback, and a new fallback model moves the revision, so a start confirmed before the change is refused.
- **U60.** A job expected to cost nothing (a chapter saved as blocked without a call) is never held by the budget, so spend over the budget cannot stop a run from recording it.
- **U61.** Status counts `done` and `flagged` only for released rows. A stale row before the translate range no longer counts as done.

### Fable

- **F1, Markdown output.** The Export page has a "Markdown chapters" section with the folder, its file count and a Copy path button.
- **F2, Learn's price.** The Learn dialog shows a plan from `planLearn`: the calls on each model (the cheap one for terms, the translate one for the style guide and voices) and their estimated cost.
- **F3, a changed holdout.** When the holdout field differs from the recorded one and translations exist, the Learn dialog says how many translated chapters the change sets aside and what translating them again costs, at most. `tsuzuki learn --holdout` prints the same sentence.
- **F4, the pair check.** "Check weak pairs" (`align --verify`) is now an `align` run, not a task, in the CLI and the UI. The run panel shows its spend live with Pause, Stop, the budget and concurrency, and the CLI shows the status line.
- **F5, flagged chapters.** Status reports `needsAttention` (flagged and refused chapters in the translate range). The pipeline no longer says "Every step is done" over them: the Translate step says how many need attention, and the summary line points to it.
- **F6, cross-site GETs.** The guard refuses any request whose `Sec-Fetch-Site` is `cross-site` with a 403, a page, the event stream or the EPUB as much as a POST.
- **F7, an unlocked read wrote.** An open without the lock (`status`, `translate --dry-run`, every read of the web UI) never creates or upgrades the database. On a novel an older Tsuzuki last used it throws `NEEDS_UPGRADE`, which now names the command to run: "This novel was last used by an older Tsuzuki. Run "tsuzuki export" in its folder once to upgrade it; that spends nothing." The CLI prints it and exits 1. In the UI every page of that novel answers 404 with the sentence, and its library card shows it alone.
- **F8, an unknown novel.** `/n/<unknown>` and its sub-pages answer 404 with "There is no novel …", and the console logs only the 404.
- **F9, wording.** The comment on `RunManager.start` now says a step whose build throws leaves its run recorded with outcome `error`. The other two slips are open (section 2).
- **S2, router links.** `NavLink` and `PageLink` are replaced by typed `Link`s, so a renamed route fails to compile.

### Integration

- **Uploads are managed files.** Each uploaded file is written atomically and recorded as kind `upload`. A new upload deletes only the files an earlier upload of that side recorded and this one does not write again; the recursive `rm` of `imports/<side>` and its allowlist entry in `tests/boundaries/cleanup.test.ts` are gone. Withdrawal keeps uploads, since they are the owner's imported source. A file the owner put in `imports/<side>/` survives a new upload.
- **`saveLearned` keeps `learned/style-basis.json`.** Schema 2 left it, and no record proves Tsuzuki wrote it. Nothing reads it, so leaving it is harmless.

## 2. Known limits

- **An old novel must be upgraded before `status` will open it.** `status`, `translate --dry-run` and the web UI's pages refuse it with the sentence above. Any command that takes the lock upgrades it; the sentence names `export`, which needs no arguments and makes no call. On a novel with nothing translated, that export upgrades the database and then exits 1 with "Nothing translated yet".
- **Files written before schema 6 are never withdrawn.** Schema 6 records nothing at upgrade, since nothing proves who wrote a file already there. A chapter file, EPUB or eval copy written by an older Tsuzuki stays until the same path is written again, which records it. That includes uploads made before schema 6: an upload into a folder that still holds them is refused, with their names, until the owner moves them out.
- **The learn re-translation cost is an upper bound.** It prices each set-aside chapter at the translate model's rates with the current bundle's prefix, before the new bundle exists. The Translate dialog plans the real run, with its own count and cost, before anything is spent.
- **A cross-site link to the panel is refused.** A link to `http://127.0.0.1:<port>/…` followed from another site's page carries `Sec-Fetch-Site: cross-site`, so it gets the 403 page. Typing the address, a bookmark and the URL `tsuzuki ui` prints all work.
- **Fable's dialog merge (S1) is deferred.** The three planned-start dialogs still each plan, show and start on their own. Merging them is a refactor with no behaviour change, and this round changed what two of them show.
- **Still open from Fable:** F9's Ctrl-C sentence with nothing running and the empty-glossary sentence; F10 (the end card follows the owner to every page, dismissed per browser); F11 (learn and prepass starts carry no confirmed revision); S3 (the symlink scan is larger than its threat); S4 (the size of the wording files).
- **Unchanged from round 4:** the `readInside` TOCTOU, the three-way lock instant, and Build refused rather than queued.

## 3. As built

Where the build departs from the plan:

- **An old novel's pages answer 404, not 409 or 200.** The router turns any loader error into a 500, and a not-found is the only other outcome a loader can choose. The layout's `getNovel` throws a not-found whose data is the sentence, and the layout loads before any page, so every page of the novel answers with it.
- **The library card's sentence moved to the server.** `novelSummary` builds the whole sentence: "This folder's settings cannot be read: …" for a broken folder, and the upgrade sentence alone for an old one.
- **An upload refuses rather than mixes.** The importer reads every chapter file in `imports/<side>/`, so an owner's chapter file there would be imported silently with the upload, and an owner's file with an uploaded file's name would be written over. Both refuse the upload with the names. Other owner files (`notes.pdf`, a subfolder) stay and the upload goes ahead; an EPUB upload reads only `book.epub`, so only a clash on that name refuses it.
- **A failed upload write can leave a mix.** Files are written one at a time, then the earlier upload's leftovers are deleted. A write that fails partway leaves the new files written so far beside the earlier upload's. The import does not run, and the next upload replaces both. A refused upload (bad files, an owner's file in the way) writes nothing.
