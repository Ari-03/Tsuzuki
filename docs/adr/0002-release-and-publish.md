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

ADR 0001 already has the answer for notes: a reply is a function of its prompt, so it may be reused whenever a prompt built now, from data that is current now, hashes the same. Translations get the same column, `translations.prompt_hash`, holding the sha256 of the prefix and body that produced the saved text. Before listing jobs, the translate step builds each stale row's prompt as it would send it now. When the hash is the row's, `restampTranslation` raises the row to the current generation without a call.

The hash leaves out the model choice. Whether text may be shown depends on what the prompt carried, not on which model answered.

After a flag on chapter N, the rows that fail the comparison are the ones that should: the chapters that carried N's tail or summary, and any chapter whose glossary section held a term only N supplied. If the rebuilt prefix differs (a core glossary entry came only from N), every row fails, which is also right, since every translation saw that entry.

A row saved with a retry note never matches, because the comparison prompt has no note. It is translated again.

## EPUB manifest

The EPUB's stamp was the generation of its build. That is wrong in both directions. A chapter blocked at its first check raises nothing, so a file holding its fan translation stayed valid. And a file whose rows were all restamped is fine but read as stale.

The record becomes a manifest: the sha256 of the file, and every item of text in it, as `{ raw, row }` for a machine chapter (the translation row's id) or `{ human, sha256 }` for a fan chapter. The file is valid when its bytes hash to the manifest's value and every item is still released. It is up to date when the items also equal what a build would hold now.

The hash also settles which build a file belongs to. The manifest is written, then the file is renamed into place. Any interleaving of two builds, in one process or several, or a crash between the two steps, leaves either a matching pair or a mismatch, and a mismatch is invalid. No build lock is needed.

The eval report keeps a generation stamp, because nothing restamps a judge's quotes. Its content moves into the stamp file, so the report and its record are one atomic write.

## Considered options

**Check the generation at each display site.** Rejected. That is what rounds 1 and 2 did, and each round found another site.

**Keep stale translations on screen with a warning.** Rejected. Stale text may echo a chapter blocked since, and a warning does not remove it.

**Restamp by components (prefix hash, context chapter list).** Rejected. That is the per-artifact basis ADR 0001 removed. The prompt hash needs no list of inputs.

**Serialize EPUB builds with a lock.** Rejected. A bare export takes no lock today so it can run beside a translate, and translate rebuilds the EPUB itself. Detecting a mismatch is simpler than making every builder wait, and it also covers a crash.

**Allowlist raw text for display too.** Rejected. The owner could not read an imported book until learn and the prepass had run.

## Consequences

- After a raise the reader shows stale chapters as set aside, the run-end export removes their files and the EPUB, and the next translate run brings back for free every chapter whose prompt did not change.
- A changed alignment or holdout changes the learned bundle and so the prefix. No row restamps and every translated chapter is bought again. The start dialog shows that count and cost first.
- Fan chapters are shown and exported only after their raw pair has been checked.
- Rows saved before schema 5 have no prompt hash and cannot be restamped.
- Two overlapping EPUB builds can leave an invalid file. The page says to build it again.
