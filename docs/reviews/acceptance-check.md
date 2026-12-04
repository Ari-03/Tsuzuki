# Product acceptance check (owner step 4)

Checked at `96c297a` on 2026-12-04 by the architect. `bun run check`: 371 pass, 2 skip (opt-in real-API smoke tests), 0 fail. This is a check of the product against what the owner asked for, not a code review.

## Verdict: READY for the owner to try with real keys

Every owner requirement is met, and the whole pipeline ran end to end from the real CLI. Nothing found blocks a first real run. Two caveats:

- **No real API call has ever been made by this code.** Both adapters are tested against SDK typings and fakes only. The first real step must be the smoke test, then a small eval, before a whole book.
- `bun link` giving a global `tsuzuki` command was not run here (it changes the owner's global Bun state). The README fallback (`bun run tsuzuki <command> -C <folder>` from the repo) is the form that was exercised.

## How it was checked

Scratch folder outside the repo, synthetic Chinese book of 30 raw chapters and 20 fan-translated chapters, built both as EPUB 3 files and as folders (`.txt`, `.md`).

| Run | Input | Engine | What it covered |
|---|---|---|---|
| `nokeys` | raw EPUB + human folder | none | Every command with no credentials |
| `zh-novel` | raw EPUB + human `.md` folder | `TSUZUKI_ENGINE=fake`, real binary, README followed literally | init, import, align, `align --verify`, learn, prepass, `eval --judge`, `translate --dry-run`, `translate --budget`, translate on a pty (status block), `export --with-human`, status |
| `n2` | raw `.txt` folder + human EPUB | real `main()` with a slow, realistic fake engine (the seam the e2e tests use) on a pty | `p`, `r`, `s` `s` keys, resume, live cost, `eval --judge`, export |
| `n3` | folders | same, OpenAI only | Whole pipeline with no Claude call, one refused chapter |
| `n4` | both EPUB | same, Claude only | A chapter the content check flags for minors, a provider refusal naming minors mid-run, the clearance pause and its recovery |
| `rt` | `tests/fixtures/epub2-ko.epub`, `ingest/ja`, `ingest/zh`, Tsuzuki's own output EPUB | none | EPUB 2 import, PDF skipped, round trip of the exported EPUB |

## Requirements

### What the owner said

| Owner requirement | Result | Where | Proof |
|---|---|---|---|
| Continue an abandoned fan translation by learning from the human chapters; translate from the raw directly | Met | `src/knowledge/learn.ts`, `src/translate/step.ts`, `src/translate/prompt.ts` | `tests/e2e/pipeline.test.ts:23`. Run `n2`: glossary locked `王明 → Wang Ming`, `青云宗 → Azure Cloud Sect` from 15 training pairs; both appear in every chapter's prefix; eval `Locked glossary 2/2 (100%)` |
| Input is an EPUB or a folder, not PDF | Met | `src/ingest/` | Runs above: EPUB 3 and EPUB 2 import, `.txt`/`.md`/`.html` folders import, `notes.pdf` is listed as skipped, a `.pdf` path is rejected with a plain sentence. `src/ingest/ingest.test.ts` |
| Claude and OpenAI independent, either usable alone, no keys yet | Met | `src/engines/factory.ts`, `src/store/config.ts` | `n3` ran everything on `openai-api` only, `n4` on `claude-api` only (judge falls back to the primary, refusals are not retried). No keys: `status` lists both as unavailable with the reason; `learn` fails with one sentence; init, import, align and export work. `src/engines/factory.test.ts` |
| See the cost live and be able to stop | Met | `src/run/controller.ts`, `src/cli/status-line.ts`, `src/cli/controls.ts` | `n2` on a pty: `spent $0.086 of $5.00 · $0.012/chapter · est. total $0.148`, `cache 44%`. `p` drained 4 in-flight chapters then `paused`; `r` resumed; `s` asked for a second `s`, then `stopped … aborted 1 (may still be billed)`. Rerun translated only the 1 chapter left. `--budget 0.01` paused before any call with `budget reached`. `src/run/controller.test.ts`, `tests/e2e/runs.test.ts` |
| Complex things built as simply as possible | Partly | | See "Complexity" below. The normal path is simple; the minors machinery is the largest single piece of the system |

### BRIEF requirements

| Requirement | Result | Where | Proof |
|---|---|---|---|
| Markdown per chapter | Met | `src/ingest/output.ts`, `src/cli/commands/export.ts` | `out/chapters/0021.md` … `0030.md` written as each chapter finished |
| EPUB rebuilt as chapters arrive | Met, one rough edge | `src/cli/commands/export.ts`, `src/cli/commands/translate.ts:178` | EPUB 3 with `mimetype` first and stored, container, OPF, nav and 30 XHTML items; every file passes `xmllint`; `unzip -t` clean; spine and nav in order (human 1–20, machine 21–30); Tsuzuki re-imports it as 30 chapters. Not run through `epubcheck` (no Java here). Rough edge: `translate` always rebuilds without the human chapters (S1 below) |
| Live cost, pause/stop/resume | Met | as above | as above |
| Optional `claude-plan` engine | Missing, by decision | `src/engines/factory.ts:59` | `status`: `claude-plan: unavailable (not implemented in v1)`. Deferred in ARCHITECTURE section 13. Optional in the brief |
| Align first, splits and merges | Met | `src/text/align.ts`, `src/knowledge/align.ts` | `src/text/align.test.ts:23` (split, merge, translator note). Runs: 20 groups, `--show`, `--verify` |
| Learn: glossary, style guide, examples, voices; no fine-tuning | Met | `src/knowledge/learn.ts`, `src/knowledge/glossary.ts` | `learned/` holds all five files; `translate --dry-run` shows them in the prefix. `src/knowledge/learn.test.ts` |
| Hold out the last chapters, translate blind, compare | Met | `src/translate/eval.ts` | `eval/report-<run>.md` with measured cost per chapter, projection for the rest, QC findings, glossary hits, length ratio, chrF, judge scores; `eval/<run>/NNNN.md` side by side. `src/translate/eval.test.ts` |
| Prepass with a cheap model | Met | `src/knowledge/prepass.ts` | `status`: `prepass claude-api claude-haiku-5-5 30 calls`; summaries appear as "Story so far" in the body |
| Prompt layout: fixed cached prefix, per-chapter body after the breakpoint | Met | `src/translate/prompt.ts`, `src/engines/claude-api.ts:106`, `src/engines/openai-api.ts:81` | `src/translate/prompt.test.ts:45` (prefix byte-identical across chapters). Dry run prints `----- prefix (cached) -----` then `----- body -----`. Cache share rose to 44–49% in the runs |
| QC on every chapter, retranslate only flagged | Met | `src/text/qc.ts` | `src/text/qc.test.ts`. Fake run: every chapter flagged for paragraph and length ratio, listed in `status`; `--retry-flagged` exists |
| Glossary matching per language | Met | `src/text/match-ko.ts`, `match-zh.ts`, `match-ja.ts`, `src/ingest/html.ts:88` | `src/text/glossary.test.ts` (Korean particles, longest-first and minimum length, ruby, katakana), `src/translate/prompt.test.ts:82` |
| Refusals: detect, one fallback retry, flag, continue; minors never routed around | Met | `src/translate/step.ts`, `src/engines/gate.ts` | `n3`: chapter 23 refused, run continued, EPUB placeholder `Chapter 23 is not translated: the model refused it (openai-api).` `n4`: chapter 24 flagged by the check got 0 translate calls and a placeholder; a refusal naming minors on 27 was not retried and paused the run. `src/knowledge/minors.test.ts`, `tests/e2e/pipeline.test.ts:65` |
| Batch / background modes | Missing, by decision | | Deferred in ARCHITECTURE section 13. v1 is synchronous with caching |
| Tests need no keys; opt-in smoke test | Met | `tests/`, `tests/smoke/` | 371 tests pass with no keys |

ACCEPTANCE R1–R5 and O1 are in place and were seen working here (content check before learn, workspace lock, kept manual groups, refused-check placeholder, honest `status`, `TSUZUKI_ENGINE=fake`). O2 (`init --provider`) and O5 (remember `--with-human`) are still open; both are listed below.

## Usability

**Can a non-programmer follow the README from no keys to a translated EPUB?** Yes, after the wording fixes made in this commit. Before them, three places would have stopped the owner:

1. The walkthrough uses a bare `tsuzuki` after `cd my-novel`, but `bun run tsuzuki` only works inside the repo folder. `bun link` is now the first setup step, with the `-C` form as the fallback.
2. "To run on OpenAI only, change the `engine` and `model` fields" did not say there are two blocks to change or which model ids exist. Changing only `translate` gives `Engine claude-api is unavailable … Set ANTHROPIC_API_KEY`, which points the wrong way. The README now has the exact two lines to paste.
3. Nothing said that `translate` rebuilds the EPUB without the fan-translated chapters, so the book the owner opens after a resumed run starts at chapter 21.

Also added: Bun as a prerequisite, how a key is set, that a fake run flags every chapter (expected), that refused chapters are not sent again, and the 200-character EPUB item cutoff.

**Is the clearance-pause recovery understandable?** Yes. The pause prints one sentence naming the chapter, why, and the three commands. `status` repeats it. In run `n4` the recovery was `learn` (0 calls, $0.00), `prepass` (0 calls, $0.00), `translate` (the 2 chapters left). The six chapters finished before the pause were kept. The owner does not need to understand generations to recover. The cost is ceremony: three commands, two of which did nothing visible.

**Does the safety machinery make the normal path confusing or fragile?** Not on the normal path. With no flagged chapter the owner never sees it: no extra prompts, no extra commands, and the content check is the prepass call that would run anyway. Two visible side effects:

- `learn` makes one cheap check call per training chapter before its own calls, booked under `prepass` in `status`. Harmless, slightly surprising in the spend table.
- Any holdout change, alignment fix or reimport after learning makes translate stop until `learn` and `prepass` are run again. Correct, and the message says so, but it turns "I fixed one alignment group" into three commands.

## Should fix (small, none blocks a first real run)

All three were fixed after this check: `export --with-human` is saved in `tsuzuki.json` (S1), `translate --retry-refused` (S2), `init --provider` and a clearer unavailable-engine error (S3).

- **S1. `translate` overwrites the full-book EPUB.** `src/cli/commands/translate.ts:178` always calls `exportBook(…, { withHuman: false, … })`. After `export --with-human` wrote 30 chapters, a `translate` with nothing to do rewrote the same file with 10. Save the choice in `tsuzuki.json` (ACCEPTANCE O5), or default to including the human chapters. Documented in the README for now.
- **S2. A refused chapter can never be tried again.** After chapter 23 was refused on an OpenAI-only setup, adding Claude and running `translate`, `translate --retry-flagged` or `translate --from 23 --to 23 --engine claude-api` all did nothing (`src/translate/step.ts:155`, pending excludes `refused`). An owner who starts with one provider and adds the second later cannot get the one fallback retry the brief allows. Owner decision: a `--retry-refused` that sends only to engines that have not refused the chapter, never for a minors block.
- **S3. OpenAI-only still means hand-editing JSON.** `tsuzuki init --provider openai|claude` (ACCEPTANCE O2) would remove the step. The unavailable-engine error (`requireEngine`, `src/cli/context.ts:227`) could also name the config block that asked for the engine.

## Nice to have

- `prepass` reports `flagged 0 · blocked 0` when its content check flagged a chapter for minors; the owner first sees `Blocked: 24` after `translate`. Print the flagged chapters at the end of `prepass` and in `status`.
- `tsuzuki status | head` dies with a Bun `EPIPE` stack trace (`src/cli/context.ts:41`).
- A missing import path prints the raw `ENOENT: no such file or directory, stat '…'`.
- A terminal reporting 0 columns renders five blank status lines (`src/cli/main.ts`, `columns: () => process.stderr.columns ?? 80`; 0 is not nullish).
- While chapters are in flight the per-chapter figure can jump (`$0.031/chapter · est. total $0.332`, then back to `$0.012` / `$0.148`): spend is counted before the chapter counts as done.
- `learn`'s live line stops before its style and voices calls (`spent $0.0046` on the last line, `$0.023 this run` in the summary).
- Under `TSUZUKI_ENGINE=fake`, `status` shows `claude-plan: ready`, and all costs are $0, so the fake run cannot show a moving cost meter. A simulated price would make the no-keys demo show the feature the owner cares about most.
- An invalid model id says it is not in the price table but does not list the ids that are.
- EPUB output was not run through `epubcheck`; do it once on a real book.

## Complexity against the owner's preference

Size: about 9,000 lines of source and 8,700 of tests. The pipeline itself (ingest, align, learn, prepass, translate, QC, eval, export, run controller, status line) is direct and reads in the order the owner uses it. One engine interface with two adapters, one SQLite file, one config file, nine commands.

The minors rule is where the weight is. Clearance generations, request `subjects`, `blocked_texts`, `refused_prompts`, the gate and the reply cache touch 13 source files (`src/store/db.ts`, `learn.ts`, `prepass.ts`, `step.ts`, `run-step.ts`, `eval.ts`, `align.ts`, `gate.ts`, `clearance.ts` and others), a 180-line ADR, about 2,100 words of ARCHITECTURE section 10, and the largest test files. That is the price of "nothing derived from a blocked chapter is ever sent again" holding under reimports, realignment and late refusals. ADR 0001 already replaced a heavier per-artifact scheme with one counter, which was the right simplification.

Things that could be removed or simplified without weakening the hard rule. Listed only; none was changed:

1. **Make the rebuild automatic.** When `translate`, `eval` or `prepass` finds the learned data stale, it could run the learn and prepass replay itself instead of stopping and asking for two commands that usually make zero calls. Same gate, same generation, less ceremony. This is the one change that would make the safety machinery invisible to the owner.
2. **Drop `align --verify`.** It is the third place that has to run its own content check, has its own budget stop and skip reporting, and `eval` already tells the owner whether the last pair lines up. `--show` and `--set` cover the manual case.
3. **Drop the fake-folder marker.** `FAKE_ENGINE_META_KEY`, `guardFakeMarker` and `markFakeUse` (`src/cli/context.ts:114-160`) exist so fake content checks never clear a chapter for a real model. A fake reply could instead be stamped so it never counts as clean notes, or the fake could refuse to run in a folder with real ledger rows. Either is smaller than a persistent marker plus a guard on every mutating command.
4. **Drop the `claude-plan` scaffolding until it is built.** `EngineId` includes it, `status` lists it, `costIsEstimate` and the `~` prefix exist for it. It is "not implemented in v1" in three places the owner can see.
5. **Trim `tsuzuki.json`.** `init` writes every knob (`qc` ratio bands, `context.*`, `cacheTtl`, `maxOutputTokens`, `thinking`). The owner needs `book`, the three model blocks, `budgetUsd`, `concurrency` and `holdout`; the rest could be defaults that are read when present.
6. **Fewer run controls.** `+`/`-` concurrency and `b` budget at runtime are rarely needed; `p`, `r`, `s` and Ctrl-C cover the brief. Removing the budget prompt also removes the only text-entry mode in the key handler.
7. **`--judge`.** A second model call per holdout chapter with its own schema, cache key and failure section. chrF, length ratio, glossary hits and the side-by-side files already answer "is this good enough". Keep only if the owner reads the scores.
8. **Text-identity blocking (`blocked_texts`).** It closes "the same chapter text at another index or after a reimport". It could be reduced to a check at import time only. This is the closest to the rule itself, so it is last on the list and should stay unless the owner wants less.

## First-run steps for the owner

```sh
# 0. Once, in the Tsuzuki folder
bun install && bun link

# 1. Optional dry run with no keys, in a throwaway folder
TSUZUKI_ENGINE=fake tsuzuki init /tmp/try --lang zh --title Try
#    … then the same commands as below with TSUZUKI_ENGINE=fake in front; delete the folder afterwards

# 2. Get a key (either provider) and check it with one tiny real call each
export ANTHROPIC_API_KEY=…        # and/or: export OPENAI_API_KEY=…
TSUZUKI_SMOKE=1 bun test tests/smoke     # run in the Tsuzuki folder

# 3. A real novel
tsuzuki init ~/novels/my-novel --lang zh --title "My Novel"   # OpenAI only: add --provider openai
cd ~/novels/my-novel
tsuzuki status                           # the engine you set up must say "ready"
tsuzuki import --raw ~/novel/raw.epub --human ~/novel/fan-tl/
tsuzuki align --show                     # check the last pair; it decides where translation starts
tsuzuki learn
tsuzuki prepass
tsuzuki eval --budget 10                 # read eval/report-<n>.md: cost per chapter, projected total, quality
tsuzuki translate --dry-run
tsuzuki translate --limit 5 --budget 10  # first five chapters; watch the status line, try p / r / s
tsuzuki export --with-human              # open out/<title>.epub and read the five chapters
tsuzuki translate --budget 60            # the rest; run it again after any pause or stop
tsuzuki export --with-human
```

If a run pauses with "What was learned … is out of date", run `tsuzuki learn`, then `tsuzuki prepass`, then the same command again.
