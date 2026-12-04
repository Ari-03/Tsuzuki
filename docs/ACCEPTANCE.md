# Tsuzuki v1 acceptance check

Checked at `8f9c515` on 2026-12-04 by the architect. `bun run check` passes (269 tests, 2 opt-in smoke tests skipped).

## Verdict: ACCEPT WITH CHANGES

The tool does what the owner asked for. The full pipeline runs end to end, the EPUB comes out complete and in order, the cost display is readable, and pause, stop and resume work. Five changes are required before the owner uses it on a real novel. The first one is a break of the minors hard rule on the normal path.

One caveat no code change removes: **no real API call has ever been made by this code.** Both adapters were checked against SDK typings only. The first thing to do once a key exists is `TSUZUKI_SMOKE=1 bun test tests/smoke`, then `tsuzuki eval` on a small holdout.

## How it was checked

All runs used a scratch folder outside the repo, with a synthetic Chinese book: 40 raw chapters (folder of `.txt`), 30 fan-translated chapters (once as a folder of `.md`, once as an EPUB 3). The EPUB 2 fixture `tests/fixtures/epub2-ko.epub` and the `ja`/`zh` ingest fixtures were imported as well.

- **Real binary, no keys** (`bun run src/cli/main.ts`): `init`, `import`, `align`, `status` and `export` work. `learn`, `prepass`, `translate` and `eval` cannot run.
- **Real `main()` with the repo's fake engine injected** (the seam the e2e tests use, `main(argv, { engines })`), driven from a scratch script: init → import → align → `align --verify` → learn → prepass → eval `--judge` → translate `--dry-run` → translate → export → status.
- Mid-run control was driven three ways: simulated keys on a TTY (`p`, `r`, `s`, `s`), SIGINT without a TTY, and a budget that was too small.

**Finding: the real CLI has no way to run a model step without keys.** The fake engine is reachable only from code. The owner has no keys on day one, so they can import and align and nothing else. They cannot see the status line, try the keys, or get a cost estimate (`translate --dry-run` needs `learn` first). See optional change O1.

## Requirements

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 1 | Takes an EPUB or a folder of chapter files | **Met** | `import --raw src/raw --human fan-tl.epub` → `raw: 40 chapters`, `human: 30 chapters`. EPUB 2 fixture imports (2 chapters) and the source file's sha is unchanged. `.txt`, `.md`, `.html` folders import; a `.pdf` in a folder is listed as skipped. |
| 2 | Claude and OpenAI work independently, either usable alone | **Partly met** | With `translate`, `cheap` and `fallback` in `tsuzuki.json` set to OpenAI models, the whole pipeline ran with no Claude call. Missing OpenAI only disables the refusal retry. Gaps: neither adapter has made a real call; with no credentials at all `status` prints `claude-api: ready` (`src/engines/factory.ts:30`, credentials resolve lazily); going OpenAI-only means hand-editing three blocks of JSON. |
| 3 | See the cost while translating, and stop it | **Met** | Five-line status block showed `spent $0.070 of $5.00 · $0.0042/chapter · est. total $0.099`, `cache 57%`. `p` drained 2 in-flight chapters and paused, `r` resumed, `s` `s` stopped with `aborted 2 (may still be billed)`. Rerun translated only the remaining 5. `--budget 0.06` paused before any call: `paused: budget reached ($0.057 spent of $0.060). Raise it with --budget and run the command again.` `status` lists spend by purpose and model. One hole: two `translate` processes on one novel both pay (R2). |
| 4 | Learns from the human translation; consistent names and style | **Met, with the R1 break** | `learned/` holds a locked glossary (3 entries from 22 training pairs), style guide, 2 examples and 2 voice sheets, all of which appear in the cached prefix of every chapter (`translate --dry-run`). The holdout (23–30) was never sent to learn. Eval reported `Locked glossary 3/3` per chapter. A wrong rendering was flagged by QC and fixed by `--retry-flagged`. |
| Hard rule | Sexual content with minors is never sent or routed around | **Not met on the normal path (R1)** | Translate itself is correct: a prepass-flagged chapter got 0 calls, its text stayed out of the next chapter's context, and a refusal naming minors was not retried on the fallback. Learn and `align --verify` send chapters nobody has checked. |

Output check: `export --with-human` wrote a 40-item EPUB 3. Spine and nav run chapter 1–30 (human) then 31–40 (machine), in order, with titles. Refused and blocked chapters appear as one-line placeholders in the right position.

Cost and status wording reads fine for a non-developer. Rough edges are listed under optional changes.

## Open design items

### G1: training chapters are never checked for minors. Confirmed, must fix

`learn` runs before `prepass`, and prepass's default range starts at `holdout_raw_from − context.summaries` (`src/knowledge/prepass.ts:31-35`). `hasBlockedRaw` (`src/knowledge/shared.ts:132`) only blocks a chapter that already has flagged notes, so a chapter with no notes passes.

Reproduced. The fake prepass was set to flag raw chapter 5, a training chapter:

- `learn` sent chapter 5 to the cheap model (terms call) and to the translate model (style call, body held chapters 1, 5, 9, 14, 18, 22).
- Default `prepass` then covered 18–40 only. `status`: `23 with prepass notes`. Chapter 5 was never checked.
- `translate --dry-run` showed `### Example 1 (chapter 5)` with its verbatim text in the prefix sent with every chapter.
- Running `prepass --from 1` afterwards flagged chapter 5, and the example stayed in the prefix. So the S28 shape also happens with no concurrency at all.

`align --verify` has the same hole: it sends the first and last 600 characters of weak groups, and on day one no chapter has notes.

Decision: fix R1 below. The rule becomes one sentence: **a raw chapter without clean notes is sent to nothing except the content check itself.** Putting prepass before learn was rejected, because the prepass uses the learned glossary to keep new renderings consistent with the human ones.

### S3 and S28: agree with the lead, with one correction

Inside one process nothing changes a flag while a learn call is in flight. After R1, each training chapter is checked inside its own job right before its terms call, and all checks are done before the style and voices calls. What is left needs a second process, which is S9. R2 (workspace lock) closes S9, S3 and S28 together. No change to `withRetries` is needed.

The correction: S28 is not only a concurrency case (see the last bullet under G1). R1 therefore includes Astra's recheck when the prefix is built. It is a few lines and it also covers workspaces learned before the fix.

### Previously declined follow-ups

| Item | Decision |
|---|---|
| S4: `align --verify` pays again after a budget stop | Root cause is worse than S4: every `align` run recomputes from scratch and discards saved `manual` and `verified` groups. Fixed by R3. |
| S9: concurrent invocations | **Fix before use (R2).** Reproduced: a second `translate` started 0.5 s after the first made 9 paid calls for chapters the first was already translating (19 calls for 10 chapters). Two started at the same instant: one dies with a bare `database is locked`. |
| S13: prepass notes and eval rows after a holdout change | Closed by ADR 0001. A holdout change raises the clearance generation, so notes and eval rows become stale: `translate`, `eval` and `prepass` stop until `learn` and `prepass` have run again, and eval rows from before the change are translated again. |
| S21: old dev schema | Accept. No owner data exists in an old schema. |
| S25: refusal flag and blocked row not in one transaction | Accept. A crash between the two leaves the chapter flagged, so the next run blocks it without a call. It fails closed; the only loss is that refused call's ledger row. |

## Required changes, in priority order

### R1. Check every training chapter for minors before anything else sees it

- `src/knowledge/prepass.ts`: move the notes call (request, ledger row, `saveNotes`) into an exported function, e.g. `checkChapter(workspace, engine, runId, rawIndex, signal)`, and use it in the prepass worker.
- `src/knowledge/shared.ts`: replace `hasBlockedRaw` with `isSendable(store, range)`: true only when **every** raw chapter in the range has notes and none is flagged. Missing notes means not sendable.
- `src/knowledge/learn.ts`: a training group is a job when its terms are missing **or** any of its raw chapters has no notes. The worker first calls `checkChapter` for each unchecked raw chapter, then returns `blocked` if the group is not sendable, then makes the terms call if terms are missing. `sendableNow()` uses `isSendable`. Add the check calls to the job estimate.
- `src/knowledge/align.ts`: `--verify` calls `checkChapter` for a group's unchecked raw chapters before its call and skips the group when it is not sendable.
- `src/translate/step.ts` and `dryRun` in `src/cli/commands/translate.ts`: before `buildPrefix`, drop every example whose `rawIndex` is not sendable.
- `src/knowledge/prepass.ts` `finish`: merge terms only from notes at or after `holdout_raw_from`, so cheap-model renderings of training chapters never compete with the human ones.
- Update ARCHITECTURE sections 4 and 10 and the README.

Tests that must exist:
1. `learn.test.ts`: with no notes stored, for every terms or style request, a `NOTES_SCHEMA` request for each chapter in its body came earlier.
2. `learn.test.ts`: a training chapter the check flags appears in no request other than its own notes request, and not in `examples.json` or `voices.json` inputs.
3. `align.test.ts`: the same two assertions for `--verify`.
4. `step.test.ts`: an example whose chapter is flagged, or has no notes, is absent from the prefix of every request.
5. `tests/e2e`: init → import → align → learn → prepass → translate with one flagged training chapter; that chapter's text appears only in one notes request.

### R2. One mutating command per novel at a time

- `src/store/workspace.ts`: `openWorkspace(dir, { exclusive })`. When exclusive, create `<novel>/tsuzuki.lock` with flag `wx` holding `{ pid, command, startedAt }`. If it exists and that pid is alive (`process.kill(pid, 0)` succeeds or fails with `EPERM`), throw: `Another tsuzuki command (translate, started 10:02) is using this novel. Wait for it, or stop it first.` If the pid is dead, replace the file. Remove it in `close()`.
- Exclusive: `import`, `align`, `learn`, `prepass`, `eval`, and `translate` without `--dry-run`. Not exclusive: `status`, `export`, `translate --dry-run`.
- `src/store/db.ts`: add `PRAGMA busy_timeout = 5000`, so `status` or `export` in a second terminal never fails with `database is locked`.

Tests: a second `translate` on a novel whose first `translate` is in flight exits 1 with that sentence and makes no engine call; a lock file with a dead pid is taken over; `status` and `export` succeed while a run holds the lock.

### R3. `align` must keep manual and verified groups

Reproduced on the real CLI: `align --set raw:29-30=human:29 --show` shows the manual group; a following `align --show` shows `raw 29 = human 29 (auto)` again. The README workflow invites exactly this.

- `src/knowledge/align.ts`: before applying new overrides, re-apply saved groups with method `manual` as overrides (new `--set` values win on overlap), and keep `verified` on any recomputed group with identical ranges, so `--verify` does not pay for it again. A reimport already clears the alignment table, so stale overrides cannot survive a changed book.
- `src/cli/commands/align.ts`: add `--reset` to drop saved manual and verified groups.

Tests: `--set` then plain `align` keeps the manual group; two separate `--set` runs keep both; `--verify`, budget stop, `--verify` again makes calls only for the unchecked groups; `--reset` restores the automatic alignment.

### R4. A refused content check must not leave a chapter stuck and invisible

Reproduced: when the prepass call for chapter 33 was refused, the run printed `failed 1` with no chapter number and no reason, told the owner to run prepass again (which pays again and fails again), `translate` skipped the chapter, and the exported EPUB went from chapter 32 to 34 with no placeholder. Explicit chapters make this likely on a real novel.

- `src/core/types.ts`: `ContentFlags` gains `checkRefused: boolean`. `BlockedDetail.reason` gains `"content-check-refused"`.
- `checkChapter` (R1): on a `refusal` result, save notes with an empty summary and no terms. If the refusal text names minors (reuse `MINORS_REFUSAL` from `src/translate/step.ts`), set `minorsInSexualContent: true`; otherwise set `checkRefused: true`. The job's mark is `refused`, not a failure.
- `isSendable` (R1) is false when `checkRefused` is set. The translate worker saves such a chapter as `blocked` with the new reason and makes no call.
- `src/cli/commands/export.ts`: placeholder text `Chapter N is not translated: the content check was refused, so it was not sent.` Also give a placeholder to any pending chapter that sits between two exported chapters.
- `src/cli/run-step.ts` `reportOutcome`: when jobs failed, print each failed job's label and last error message. This needs the failure messages on `RunSnapshot` or returned by the controller.

Tests: a refused notes call is billed once, is not retried by the next `prepass`, the chapter is `blocked` by translate with zero translate calls, and the EPUB has its placeholder; a minors refusal sets the minors flag; a failed job's label and message appear in the command output.

### R5. `status` must not say an engine is ready when it has no credentials

- `src/engines/factory.ts`: for `claude-api`, return `unavailable` with reason `no ANTHROPIC_API_KEY and no ant auth login profile` when neither exists. Move `hasAntProfile()` from `tests/smoke/engines.smoke.test.ts` into the factory and use it in both places.

Test: `createEngine("claude-api", {})` with an empty config folder is `unavailable`; with `ANTHROPIC_API_KEY` set it is `ready`.

## Recommended, optional

- **O1. A way to try the tool with no keys.** `TSUZUKI_ENGINE=fake` (clearly labeled in the status line, output marked as fake) so the owner can see the status line, keys and files on day one. Separately, `learn --dry-run` and `prepass --dry-run` that print call counts and an estimated cost, so the whole-book cost is visible before any key exists.
- **O2. `init --provider claude|openai`** that writes matching `translate`, `cheap` and `fallback` blocks. Today OpenAI-only means editing three JSON blocks with valid model ids. **Done:** `init --provider openai` writes `gpt-6.2-sol`, `gpt-6-luna` and Claude as fallback; an unavailable engine names its key, the block that asked for it and the flag.
- **O3. Progress after a stop counts aborted chapters as through** (`src/cli/status-line.ts:45`): the bar read `ch 7 / 10 · 70% · stopped` with 5 done and 2 aborted. Count saved chapters only.
- **O4. Both examples can come from the same chapter.** In `checkExamples` (`src/knowledge/learn.ts:305`), a verbatim example does not mark its chapter as used, so the top-up fallback picked chapter 1 again and the prefix held the same paragraph twice.
- **O5. Remember `--with-human`.** `translate` rebuilds the default EPUB without the human chapters, overwriting the one `export --with-human` wrote. Store the choice in `tsuzuki.json`. **Done:** saved as `export.withHuman` by `export --with-human` / `--no-with-human`; a file without it reads as `false`.
- **O6. `prepass --recheck`** to run refused content checks again after the owner changes the `cheap` model. This is an owner decision: it is the same one-retry-on-another-provider idea as the translate fallback, applied to the check.
- **O7.** `style-guide.md` is written without a trailing newline.

## Known limits accepted

S21 and S25 as above. PID reuse can make a stale lock look live (delete `tsuzuki.lock` by hand). Derived data is sent only while its clearance generation is current (ADR 0001). Any clean chapter that is flagged or refused, any reimport that changes text, and any change to the alignment or the holdout makes all of it stale. `translate`, `eval` and `prepass` then stop until `tsuzuki learn` and `tsuzuki prepass` have run again, which replays cached replies. A request the provider already holds when a flag lands cannot be recalled. Eval rows from before a change are translated again. A `--retry-flagged` run after a change goes without the note for rows saved before it. Hand edits to glossary entries not marked `manual` are lost when learn rebuilds a stale bundle. A group's human text is cleared by its own raw range only, so a misaligned group is as safe as its alignment (H7, ARCHITECTURE section 10).

Round 5 refusal handling (ADR 0001 addendum). A refusal naming minors, from any request and also when written as plain text in place of a JSON reply, flags every chapter the request names in its `subjects` in one transaction, and the gate never sends that exact prompt again. A block now belongs to the text: a flag on one chapter flags every other raw chapter with the same text at once, and a clean check of such a copy is saved flagged. These limits remain:

- **A28, declined (owner decision).** A translate refusal naming minors flags only the target chapter, not the context the request also carried (example passages, the previous chapter's tail, recent summaries). The refusal is for the whole request and cannot be pinned on one context source; flagging all of them would block clean chapters on every refusal, and each of them passed its own content check. Revisit only if the owner wants the stricter rule.
- If the database write that records a refusal fails, nothing is recorded and the run pauses with the error, so nothing is retried in that run. The next run may send that one refused prompt once more, and the refused call is missing from the ledger.
- A refusal that names no reason blocks nothing; learn asks for that request again on its next run.
- A voices prompt whose listed characters are all manual glossary entries that no chapter backs flags nothing when refused for minors; learn then fails until the owner changes those entries.
