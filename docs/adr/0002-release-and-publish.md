---
status: accepted
---

# Release reads, translation restamps and the EPUB manifest

ADR 0001 says translation text is current only while its stamp equals the clearance generation. The gate enforces that for requests. Nothing enforced it for text that is shown, exported or scored: the store's read meant "latest row" and each caller added its own checks. Two UI review rounds found the reader, the chapter files, the EPUB and the eval report each missing one. This ADR puts the rule in the store, makes stale translations cheap to recover, and replaces the EPUB's generation stamp with a record of what the file holds.

## Release

Text leaves the store for display, export or scoring through reads that apply the rule themselves.

- `releasedTranslation(rawIndex, purpose)` returns the latest row only when its generation equals the counter and the chapter's notes do not block it.
- `releasedChapter(side, index)` returns a raw chapter unless its notes block it, and a human chapter only when it lies in an aligned pair whose raw chapters all have clean notes. Human text is cleared by its own raw range (H7), so a human chapter outside a pair, or in a pair not checked yet, is cleared by nothing.
- `latestTranslation` keeps the old meaning for the translate step's bookkeeping. `currentTranslation` is removed, so no call site inherits the old meaning by accident.

Raw text is released on "not blocked" and human text on "known clean". The difference is on purpose. A raw chapter carries its own flag, and the owner must be able to read what was imported before any check has run. A human chapter has no flag of its own, so the only safe default is to wait for its pair.

## Restamp

A raise makes every translation stale, and stale rows are work for translate. Buying the whole book again on every flag is not acceptable.

ADR 0001 already has the answer for notes: a reply is a function of its prompt, so it may be reused whenever a prompt built now, from data that is current now, hashes the same. Translations get the same column, `translations.prompt_hash`, holding the sha256 of the prefix and body that produced the saved text. Before listing jobs, the translate step builds each stale row's prompt as it would send it now. When the hash is the row's, `restampTranslation` raises the row to that generation without a call. The step passes the generation it built the prompt at, and the write happens only while the counter still equals it, so a raise that lands between the comparison and the write leaves the row stale.

The hash leaves out the model choice. Whether text may be shown depends on what the prompt carried, not on which model answered.

After a flag on chapter N, the rows that fail the comparison are the ones that should: the chapters that carried N's tail or summary, and any chapter whose glossary section held a term only N supplied. If the rebuilt prefix differs (a core glossary entry came only from N), every row fails, which is also right, since every translation saw that entry.

A row saved with a retry note never matches, because the comparison prompt has no note. It is translated again.

## EPUB manifest

The EPUB's stamp was the generation of its build. That is wrong in both directions. A chapter blocked at its first check raises nothing, so a file holding its fan translation stayed valid. And a file whose rows were all restamped is fine but read as stale.

The record becomes a manifest: the sha256 of the file, and every item of text in it, as `{ raw, row }` for a machine chapter (the translation row's id) or `{ human, sha256 }` for a fan chapter, where the hash covers the chapter's title and text, since the file embeds both. A manifest from before that rule names fan chapters by their text alone, so it reads as invalid. The file is valid when its bytes hash to the manifest's value and every item is still released. It is up to date when the items also equal what a build would hold now. Both are decided inside one read transaction (`store.snapshot`), so the answer holds for one state of the database.

The hash also settles which build a file belongs to. The manifest is written, then the file is renamed into place. Any interleaving of two builds, in one process or several, or a crash between the two steps, leaves either a matching pair or a mismatch, and a mismatch is invalid.

## Withdrawal

Release reads guard what Tsuzuki shows. The owner also opens files directly: `out/chapters/NNNN.md`, the EPUB, and an eval run's `.md` copy and side files. `withdrawUnreleased(workspace)` is the one function that removes those whose text is no longer released: a chapter file without a released `done` or `flagged` row, an EPUB whose `epubState` is not `valid`, and an eval run's copies when its record is not current (a side file also when its group is not released now). A record that is not current is itself rewritten down to its numbers (cost facts, chapter statuses and costs), since its markdown, chapter text and findings may quote a chapter blocked since. When that rewrite fails the record is deleted instead, since it is Tsuzuki's own derived file; when the delete fails too, withdrawal throws, and a run reports it as a warning. It runs under the novel's lock at the end of every run whatever its outcome, at the end of import and align, and inside every build.

Withdrawal deletes only files Tsuzuki can prove it wrote: this exact file, never recursively, never through a link. Guessing from names deleted the owner's notes in an eval folder, followed a side folder that was a link out of the novel, and missed an EPUB under an earlier title and a build's staging file. Recording a path before the write was not proof either: a build that failed at its rename left the owner's EPUB at a recorded path, and an EPUB or upload the owner put in place of Tsuzuki's sat under Tsuzuki's record. So every writer records in the store's `managed_files` the staging name it writes first, and, once the rename has succeeded, the published path, relative to the novel folder, with the sha256 of the bytes it published: chapter files, EPUBs, eval records, their `.md` copies and side files. Withdrawal walks those records, never a folder. It deletes a recorded path only while the file there matches (`isManaged`): no folder between the novel and the file is a link (the real path of its folder equals its logical path, so a link to a folder inside the novel is refused too), the path is a regular file by `lstat`, and its bytes hash to the record. A staging file matches by its random name, since a crash may leave it half written. Otherwise it drops the record and leaves the file. A writer refuses to write through a folder inside the novel that is a link, before it creates anything, so it never publishes a file where its record does not lead and withdrawal then cannot delete it. Every file it did not write, or that was replaced since, is left alone. A database upgraded to schema 6 records nothing, and a record from before schema 7 has no hash, so those files stay until Tsuzuki writes them again. The web UI's uploads into `imports/<side>/` are recorded too, as `upload`; withdrawal keeps them, since they are the owner's source, and only the next upload of that side deletes them, under the same check.

A build that started before a withdrawal could rename its file into place after it, and bring back an EPUB that was just removed. So every builder holds the novel's lock: `tsuzuki export`, the web Build, and translate's rebuilds inside its run. Inside one process a translate run rebuilds its EPUB, and so withdraws, while its workers write chapter files, so the lock is not enough there: a chapter held at its rename could be forgotten by withdrawal and then published without a record. Every write and delete of a novel's managed files therefore takes one in-process mutex per novel (`withManagedFiles`). Withdrawal holds it for its whole walk, and a chapter writer reads its row while holding it, so it publishes only what is released when it writes. An EPUB build reads the book's contents inside the turn that publishes it, for the same reason. The manifest still matters, for a crash between the manifest and the rename, and for a file the owner replaced.

The eval report keeps a generation stamp, because nothing restamps a judge's quotes. Its content moves into the stamp file, so the report and its record are one atomic write.

## Considered options

**Check the generation at each display site.** Rejected. That is what rounds 1 and 2 did, and each round found another site.

**Keep stale translations on screen with a warning.** Rejected. Stale text may echo a chapter blocked since, and a warning does not remove it.

**Restamp by components (prefix hash, context chapter list).** Rejected. That is the per-artifact basis ADR 0001 removed. The prompt hash needs no list of inputs.

**Serialize EPUB builds with a lock.** First rejected: a bare export took no lock so it could run beside a translate, and the manifest detects a mismatch. Adopted with withdrawal (above): a late build would otherwise publish a file withdrawn meanwhile. A bare export now waits for a running command, like every other command that writes to the novel folder.

**Allowlist raw text for display too.** Rejected. The owner could not read an imported book until learn and the prepass had run.

## Consequences

- After a raise the reader shows stale chapters as set aside, the run-end export removes their files and the EPUB, and the next translate run brings back for free every chapter whose prompt did not change.
- A changed alignment or holdout changes the learned bundle and so the prefix. No row restamps and every translated chapter is bought again. The start dialog shows that count and cost first.
- Fan chapters are shown and exported only after their raw pair has been checked.
- Rows saved before schema 5 have no prompt hash and cannot be restamped.
- An owner's file in `out/` or `eval/` is never deleted, whatever its name, and neither is one the owner put in place of a file Tsuzuki wrote. Files written before schema 6, or recorded before schema 7, are not withdrawn until written again; the release reads still keep them off every page.
- No write publishes over a file of the owner's (`ownerFileAt`): a build, a chapter write or an upload refuses, naming the file and asking the owner to move it, or for an EPUB to choose another `--epub` path. A build checks all its destinations first, so a refused build writes nothing. A file with exactly the bytes about to be written is taken as Tsuzuki's. A path outside the novel, an `--epub` the owner named, is written over as before.
- A crash between a rename and its record leaves the published file unrecorded (or under the earlier hash), so it is never withdrawn, and the next write of that path refuses until the owner moves it. Losing track of a file is the safe failure; deleting one is not.
- `tsuzuki export` fails while another command holds the novel. A crash between the manifest and the rename leaves an invalid file, and the page says to build it again.
- **Known limit.** `readInside` resolves the real path and then opens it, so a folder on that path swapped for a link between the two could still redirect the read; under the local, single-user threat model only the owner can do that.
