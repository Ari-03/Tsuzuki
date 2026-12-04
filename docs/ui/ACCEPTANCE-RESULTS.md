# Tsuzuki web UI: Neon acceptance results

Checked: branch `feat/web-ui` at `f659c29` (round-6 re-verification of criteria 21, 40, automated suites, and round-6 owner spot-checks; initial full 50-criterion pass at `688ea86`), on 2026-12-04.
Checker: Gemini 4 Neon.

## Verdict: MATCHES

All **50 of 50** acceptance criteria pass (**0 FAIL, 0 UNVERIFIED**). Both gaps found at `688ea86` are resolved in round 6 (`f659c29`, see [round6.md](round6.md)) and verified live:

- **Criterion 21 (PASS):** Re-tested live against the real production `tsuzuki ui` build pointed at a loopback Anthropic mock. HTTP 400 credit-balance errors and HTTP 401 auth errors now pause immediately after the first request with the provider's message and **Resume**/**Stop** buttons, and finish cleanly once the mock succeeds and **Resume** is pressed. HTTP 529 overloaded responses retry transparently in the gate and finish with zero failed chapters.
- **Criterion 40 (PASS):** All 858 unit and CLI e2e tests pass, and every changed assertion in `git diff main -- tests/ 'src/**/*.test.ts'` matches a deliberate ADR 0002 / rounds 3–6 safety or concurrency change whose reason is documented in `round3.md`–`round6.md`.
- **Round-6 owner spot-checks:** Verified live that an owner-placed file at `out/<title>.epub` is never overwritten by **Build** (the page shows a plain refusal naming the file and leaves the bytes untouched), and that the **Learn**, **Translate**, and **Check weak pairs** dialogs each show the model route(s) and budget cap and start/finish cleanly.

## Tallies

### Automated suites

| Command | Result | Details |
|---|---|---|
| `bun run check` | PASS | `biome check .` (227 files, 0 issues), `bun run build:ui` (Vite 8.4.1 client + SSR), `tsc --noEmit && tsc --noEmit -p ui`, `bun test`: **858 pass, 2 skip** (real-API smoke tests), **0 fail** (4,457 `expect()` calls across 67 files, 13.80s; no API keys set) |
| `bun run check:e2e` | PASS | `bun run build:ui`, `bun test ./ui/e2e/*.e2e.ts`: **54 pass, 0 fail** (645 `expect()` calls across 10 files, 85.21s; no API keys set) |

### Acceptance criteria (`docs/ui/ACCEPTANCE.md`)

| Verdict | Count |
|---|---|
| **PASS** | **50** |
| **FAIL** | **0** |
| **UNVERIFIED** | **0** |
| **Total** | **50** |

## Criterion-by-criterion results

| ID | Verdict | Evidence |
|---|---|---|
| 1 | **PASS** | `src/cli/commands/ui.test.ts` (`resolveLibrary`, `startServer`); live `TSUZUKI_ENGINE=fake bun run src/cli/main.ts ui --novels <dir> --port <p> --no-open` printed one line (`Tsuzuki is running at http://127.0.0.1:55618 (Ctrl-C to quit)`) and listed novels (`/tmp/tsuzuki-neon/01-library-empty.png`); running from inside a novel folder served `/n/neon-claude` with 200. (Browser auto-open via macOS `open` verified by inspection in `src/cli/commands/ui.ts:105-153`; `--no-open` used headlessly.) |
| 2 | **PASS** | `ui/src/server/runs.test.ts` (`shutdown("drain")`); live idle `SIGINT` ended `tsuzuki ui` cleanly with no lock; live mid-run 1st `SIGINT` drained and saved 1 in-flight chapter, exited 0, left no lock; rapid 2nd `SIGINT` aborted in 68ms with 0 chapters saved and no lock. |
| 3 | **PASS** | `ui/e2e/settings.e2e.ts` (`a provider that is not set up...`), `ui/src/server/views.test.ts`; live `tsuzuki ui` with unset API keys and empty `HOME` opened cleanly, and Settings, Pipeline, and Alignment's check dialog all named the missing provider and terminal setup (`/tmp/tsuzuki-neon/12-no-keys-settings.png`, `/tmp/tsuzuki-neon/13-no-keys-pipeline.png`). |
| 4 | **PASS** | `ui/e2e/shell.e2e.ts`, `ui/e2e/flow.e2e.ts`, `src/app/novel.test.ts`; live browser created Claude (`zh`) and OpenAI (`ko`) novels, landed on `/import`, and `tsuzuki status -C <folder>` exited 0. |
| 5 | **PASS** | `ui/e2e/shell.e2e.ts` (`a bad folder name...`), `ui/src/server/library.test.ts`; live browser refused `a/b`, `..`, `../escape`, and `.hidden` with a plain sentence and created nothing. |
| 6 | **PASS** | `ui/e2e/import.e2e.ts` (folder + `.pdf` skipped, EPUB import, blocked title withheld), `ui/src/server/tasks.test.ts`; live browser imported folder + skipped `notes.pdf` (`/tmp/tsuzuki-neon/02-import-done.png`), imported `tests/fixtures/epub2-ko.epub`, and after pairing+prepass reimported fan side showing cleared titles `"Chapter 1"` to `"Chapter 10"`. |
| 7 | **PASS** | `ui/e2e/import.e2e.ts:75`; live browser verified SHA-256 hashes of every raw and fan source file were identical before and after import. |
| 8 | **PASS** | `ui/src/server/start-rules.test.ts`; live browser uploaded a modified raw chapter 3 -> Pipeline marked Align `Next`, Learn `Out of date`, and showed the clearance card (`/tmp/tsuzuki-neon/11-reimport-clearance.png`). |
| 9 | **PASS** | `ui/e2e/pipeline.e2e.ts`, `ui/e2e/flow.e2e.ts`, `ui/src/server/views.test.ts`; live browser walked all 7 steps from empty novel to downloaded EPUB without the terminal (`/tmp/tsuzuki-neon/04-pipeline-learn-next.png`, `/tmp/tsuzuki-neon/07-pipeline-done.png`). |
| 10 | **PASS** | `ui/e2e/import.e2e.ts` (`alignment`), `src/app/novel.test.ts` (`alignNovel`), `ui/src/server/tasks.test.ts`; live browser verified default `Low confidence` filter, manual fix saved & preserved across re-align, and paid check confirmation + free Cancel (`/tmp/tsuzuki-neon/03-alignment.png`). |
| 11 | **PASS** | `ui/e2e/pipeline.e2e.ts:108-130`, `ui/e2e/learned.e2e.ts:78-83`; live browser verified both Translate and Eval dialogs display chapter count, estimated cost, and no-budget warning, and Cancel sends/spends nothing. |
| 12 | **PASS** | `ui/e2e/pipeline.e2e.ts:99-103`, `ui/e2e/learned.e2e.ts:152-158`, `src/app/runs.test.ts:95-112`, `ui/src/server/runs.test.ts:306-326`. |
| 13 | **PASS** | `ui/e2e/shell.e2e.ts:109-157`, `ui/e2e/flow.e2e.ts:184-217`; live browser verified progress, model, cache share, spent vs budget, per-chapter cost, expected total, and flagged/refused/blocked/failed counts updating without reload across Pipeline, Settings, and Glossary (`/tmp/tsuzuki-neon/16-live-run-panel.png`). |
| 14 | **PASS** | `ui/e2e/shell.e2e.ts:129-133`, `ui/e2e/flow.e2e.ts:185-189`, `ui/e2e/estimate.e2e.ts:42-46`, `ui/src/server/runs.test.ts:417-428`; live screenshot `/tmp/tsuzuki-neon/16-live-run-panel.png`. |
| 15 | **PASS** | `ui/e2e/shell.e2e.ts:135-144`, `ui/e2e/flow.e2e.ts:190-217`, `ui/src/server/runs.test.ts:177-209`; live browser paused, drained in-flight chapter, showed `Paused` (`/tmp/tsuzuki-neon/17-paused-run.png`), and resumed the same run. |
| 16 | **PASS** | `ui/e2e/shell.e2e.ts:145-153`, `ui/e2e/flow.e2e.ts:218-235`, `ui/src/server/runs.test.ts:211-240` (confirmation dialog when in flight, cut-off count and billing notice on end card). |
| 17 | **PASS** | `ui/e2e/flow.e2e.ts:242-256`, `ui/src/server/runs.test.ts:211-240` (rerun skips previously saved chapters; call log confirms zero duplicates). |
| 18 | **PASS** | `ui/e2e/flow.e2e.ts:195-229` (second tab mirrors live run); live Playwright run closed the original tab at `"1 of 8 chapters"` and reopened at `"5 of 8 chapters"` with the run still progressing. |
| 19 | **PASS** | Live test `SIGKILL`ed the server child process mid-run after 2 saved chapters: 0 saved chapters lost; restarting the server displayed `"did not finish. Tsuzuki was closed while it ran."` (`/tmp/tsuzuki-neon/15-crash-did-not-finish.png`), and starting Translate again sent only the 6 remaining chapters. |
| 20 | **PASS** | `ui/src/server/runs.test.ts:242-265`; live browser hit budget cap (`"Paused: the budget is reached ($0.0066 spent of $0.0067)"`, `/tmp/tsuzuki-neon/18-budget-paused.png`), raised budget to `$99` via `"Set and resume"`, finished the run, and retained `$99.00` after a full server restart. |
| 21 | **PASS** | `ui/e2e/engine-errors.e2e.ts`, `ui/server-imports.test.ts`; live re-verification at `f659c29` against real production `ANTHROPIC_API_KEY=sk-ant-mock ANTHROPIC_BASE_URL=http://127.0.0.1:<mock> bun run src/cli/main.ts ui` on 3-chapter translates: (1) HTTP 400 `"Your credit balance is too low to access the Anthropic API."` paused immediately after 1 request (0 retries while paused) showing `"Paused: the provider says the account is out of credit ..."` with **Resume** and **Stop** (`/tmp/tsuzuki-neon-r6/01-c21-400-paused.png`), and finished with 3 chapters saved (4 total requests) after switching the mock to succeed and clicking **Resume** (`/tmp/tsuzuki-neon-r6/02-c21-400-resumed-finished.png`); (2) HTTP 401 `invalid x-api-key` paused after 1 request showing `"Paused: the provider did not accept the sign-in ..."` with **Resume**/**Stop** (`/tmp/tsuzuki-neon-r6/03-c21-401-paused.png`) and finished after **Resume** (4 total requests, `/tmp/tsuzuki-neon-r6/04-c21-401-resumed-finished.png`); (3) two HTTP 529 `overloaded_error` responses followed by success retried transparently in the gate and finished with 3 chapters saved and 0 failed (5 requests across 3 unique chapters, `/tmp/tsuzuki-neon-r6/05-c21-529-retried-finished.png`). |
| 22 | **PASS** | `ui/e2e/estimate.e2e.ts`, `ui/src/shared/eval-report.test.ts`, `ui/src/shared/words.test.ts` (`~` on estimated amounts); live browser verified UI Settings `"Spend so far"` total (`$0.03`) and per-purpose rows matched `tsuzuki status --json`. |
| 23 | **PASS** | Audited `ui/src/api/` and GET loaders (no GET calls an engine); live test visited all 9 routes and opened/cancelled the Translate dialog with `0` engine calls recorded. |
| 24 | **PASS** | `ui/e2e/chapters.e2e.ts:120-166` (all filter counts, reload persistence, early Blocked state), `ui/src/server/chapters.test.ts:183-242` (exact agreement with `statusReport`). |
| 25 | **PASS** | `ui/e2e/chapters.e2e.ts:168-189`, `ui/src/server/chapters.test.ts:264-275,379-443`, `ui/src/components/reader.tsx:207-278`; live browser verified 3 side-by-side columns (`x=240, 592, 944`) scrolling together inside one page grid (`/tmp/tsuzuki-neon/06-reader-side-by-side.png`). |
| 26 | **PASS** | `ui/e2e/chapters.e2e.ts:191-202,251-310`, `src/app/runs.test.ts:264-310` (problems listed in words; Redo sends only flagged chapters and leaves pending gaps untouched). |
| 27 | **PASS** | `ui/e2e/chapters.e2e.ts:217-240`, `ui/src/server/chapters.test.ts:290-298`; live browser clicked `"Send to openai-api…"` on refused chapter 13, verified OpenAI received the call, and after OpenAI also declined, verified no retry button remained. |
| 28 | **PASS** | `ui/e2e/chapters.e2e.ts:152-156,204-215` (minors-flagged), `ui/src/server/chapters.test.ts:204-214,245-262`; live browser verified `checkRefused: true` chapter 14 appeared as Blocked in the table with plain-language explanation in the reader, no text, and 0 buttons (`/tmp/tsuzuki-neon/20-blocked-check-refused.png`). |
| 29 | **PASS** | `ui/e2e/pipeline.e2e.ts:363-365`, `ui/src/server/runs.test.ts:298-303`, `src/translate/step.test.ts`, `src/knowledge/minors.test.ts`; live browser ran Translate over the full range with blocked chapter 14 and verified `0/6` engine calls carried it. |
| 30 | **PASS** | `ui/e2e/pipeline.e2e.ts:296-447` (pause, clearance card, ordered 3 steps, reload persistence, earlier chapters withheld from reader & EPUB then restamped free without a 2nd paid call), `ui/src/server/clearance.test.ts:38-164`; live browser verified clearance card survives a real server stop and restart. |
| 31 | **PASS** | `ui/src/server/start-rules.test.ts`, `ui/src/shared/words.test.ts:370-390`; live browser verified the clearance card with its matching first sentence for alignment changed, holdout changed, and raw chapters reimported with changed text (`/tmp/tsuzuki-neon/11-reimport-clearance.png`). |
| 32 | **PASS** | `ui/src/server/runs.test.ts:399-415`; live `tsuzuki ui` (without `TSUZUKI_ENGINE=fake`, with API key set) showed the fake-folder warning banner (`/tmp/tsuzuki-neon/14-fake-folder-warning.png`) and refused starting Learn with `"This novel was used with the fake engine... Start a new novel to translate for real."`. |
| 33 | **PASS** | `ui/e2e/learned.e2e.ts`, `ui/e2e/glossary-edit.e2e.ts`, `ui/e2e/flow.e2e.ts:157-173,259`, `ui/src/server/glossary.test.ts` (survives reload & Learn rebuild, used in next translate, refused during run); live browser verified add/edit/tabs and disabled button during run (`/tmp/tsuzuki-neon/09-glossary.png`). |
| 34 | **PASS** | `ui/e2e/learned.e2e.ts:71-150`, `ui/e2e/estimate.e2e.ts`; live browser verified report facts strip (measured per chapter + projected rest of book) and side-by-side held-out reader (`/tmp/tsuzuki-neon/05-eval-report.png`, `/tmp/tsuzuki-neon/06-reader-side-by-side.png`). |
| 35 | **PASS** | `ui/e2e/settings.e2e.ts:52-101`, `ui/e2e/flow.e2e.ts:261-285`, `ui/src/server/download.test.ts` (409 for invalid/swapped/blocked EPUB), `ui/src/server/tasks.test.ts`; live browser verified EPUB build, Markdown chapters section (`/tmp/tsuzuki-neon/08-export.png`), remembered fan-first choice, and downloaded EPUB parsed cleanly via `@storyteller-platform/epub` (`Neon Claude Book`, 14 spine items). |
| 36 | **PASS** | `ui/e2e/settings.e2e.ts:103-149`, `ui/src/server/tasks.test.ts:216-260`; live browser verified provider readiness, changing models (including Claude-only and OpenAI-only with `"No backup"`), budget, concurrency (`/tmp/tsuzuki-neon/10-settings-claude-only.png`), and Save disabled with a sentence during a run. |
| 37 | **PASS** | `ui/e2e/flow.e2e.ts:361-457` (banner, readable, refused with CLI sentence), `ui/e2e/import.e2e.ts:187-235` (CLI command between two polls); live browser verified Chapter table updated automatically within seconds after a real CLI `tsuzuki translate` saved chapters. |
| 38 | **PASS** | `ui/src/server/runs.test.ts:159-161,189`; live test ran real CLI `tsuzuki translate` against a UI-paused novel (exit 1, `"Another tsuzuki command (translate from the web UI, ...) is using this novel."`) while running CLI `tsuzuki translate` on a second novel succeeded (exit 0). |
| 39 | **PASS** | Live tests verified `tsuzuki status --json` and UI chapter/spend counts agreed after both UI runs and CLI runs on the same novels. |
| 40 | **PASS** | All 858 unit and CLI e2e tests pass (0 fail). Audited `git diff main -- tests/ 'src/**/*.test.ts'` (15 modified existing test files) against `round3.md`–`round6.md`: every changed assertion is deliberate with its reason documented (`src/store/db.test.ts` schema 7/8 and `src/translate/step.test.ts` U68 refused fallback in `round6.md` §4; `src/translate/step.test.ts` `[4, 6, 7]` in `round3.md` §6; `tests/e2e/runs.test.ts` locked `export` exit 1 in `round4.md` §1 U38 & §3; plus behavior-documented round 3–5 test updates: `style-basis.json` kept in `src/store/workspace.test.ts` & `tests/e2e/runs.test.ts` per `round5.md` §1 Integration, `tests/e2e/runs.test.ts` minors-refusal export and `src/translate/eval.test.ts` U22 omitted blocked rows per `round3.md` §1/§5, `src/ingest/ingest.test.ts` per `round3.md` §3 / `round5.md` U51–U53 / `round6.md` U62, and `src/knowledge/align.test.ts` refactored for sync `align` + `verifyStep` run per `round5.md` §1 F4/U57). Zero undocumented or accidental regressions. |
| 41 | **PASS** | Live `lsof -nP -iTCP:<port> -sTCP:LISTEN` against `tsuzuki ui` showed `TCP 127.0.0.1:55618 (LISTEN)` only (no wildcard or LAN bind). |
| 42 | **PASS** | `ui/src/server/guard.test.ts`, `ui/src/server/serve.test.ts`, `ui/src/server/tasks.test.ts:443-444`, `ui/e2e/flow.e2e.ts:292-359`; live raw-HTTP test verified all 11 wrong-`Host`, wrong-`Origin`, POST-without-`Origin`, and cross-site-`GET` probes across `/`, `/_serverFn/...`, `/api/novels/<id>/import`, and `/api/novels/<id>/events` returned `403`. |
| 43 | **PASS** | `ui/src/server/library.test.ts`, `ui/src/server/uploads.test.ts`, `ui/src/server/serve.test.ts:87-93`, `ui/e2e/shell.e2e.ts:97-107`; live raw-HTTP test verified `/../package.json`, `/%2e%2e/package.json`, and `/n/.hidden` returned `404`. |
| 44 | **PASS** | `ui/e2e/settings.e2e.ts:151-167`, `ui/src/server/views.test.ts:267-292`; live `tsuzuki ui` with `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` set checked 119 responses, DOM, `localStorage`, cookies, and `tsuzuki.json`: 0 leaks and 0 key input fields. |
| 45 | **PASS** | `ui/e2e/chapters.e2e.ts:28,242-249` (model output); live browser tested `<script>` and `onerror` simultaneously in raw chapter, fan chapter, and model output—all rendered as literal text and 0 scripts executed. |
| 46 | **PASS** | `bun run check` (858 pass, 2 skip, 0 fail) and `bun run check:e2e` (54 pass, 0 fail) both passed at `f659c29` with `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` unset and no network calls. |
| 47 | **PASS** | `biome.json` sets `noExplicitAny: "error"` and `noNonNullAssertion: "error"`; `biome check .` reported 0 issues across 227 files; `grep -rn "biome-ignore" ui/src src/app` returned only 3 `noArrayIndexKey` comments. |
| 48 | **PASS** | `grep -rE "bun:sqlite|tsuzuki\.lock|anthropic" ui/dist/client` returned empty (0 matches). |
| 49 | **PASS** | Non-test imports from `src/` in `ui/src` and `ui/server.ts` reach pipeline logic exclusively through `src/app` (plus `src/core`, `src/store`, `src/engines/{engine,factory}`); grep confirmed zero duplicated controller, gate, budget guard, or step builders in `ui/`. |
| 50 | **PASS** | `ui/package.json` pins exact versions (no `^` or `~`) for all 15 dependencies; `@tanstack/react-start` is `1.170.0`, resolving `@tanstack/start-server-core@1.169.45` (includes CVE-2026-102989 fix); `bun.lock` is tracked in git. |

## Round-6 re-verification & owner spot-checks

No acceptance criteria failed at `f659c29`. In addition to re-verifying Criteria 21 and 40 above, the following round-6 owner-facing behaviours were spot-checked live in Chromium against `tsuzuki ui` (screenshots in `/tmp/tsuzuki-neon-r6/`):

- **Owner-placed EPUB is never overwritten by Build (U62):** Replaced a translated novel's `out/my-precious-book.epub` with custom bytes (`OWNER-HAND-EDITED-EPUB-DO-NOT-OVERWRITE-12345`) and clicked **Build the EPUB** on `/n/owner-epub/export`. Build refused with ``Tsuzuki did not write "out/my-precious-book.epub" in the novel folder, so it will not write over it. Move that file out of the way, or choose another EPUB path with `tsuzuki export --epub <path>`, then try again.`` and left the file's bytes untouched (`/tmp/tsuzuki-neon-r6/06-r6-owner-epub-refused.png`). *(Minor copy note: the inline Export status line keeps the CLI backtick phrase `` `tsuzuki export --epub <path>` `` while the top error card says `"Export"`.)*
- **Model route & budget shown before starting, and Start works (U69, U70, F2, F4):**
  - **Check weak pairs** (`/n/dialogs-align/align`): dialog named `claude-haiku-5-5` and `$0.00 of the $10.00 budget`, and clicking **Check the pairs** started and finished (`Align finished. 1 pair saved.`, `/tmp/tsuzuki-neon-r6/07-r6-pair-check-dialog.png`).
  - **Learn** (`/n/dialogs-align`): dialog named both `claude-haiku-5-5 on claude-api, low effort` (terms/checks) and `claude-sonnet-5-5 on claude-api, medium effort` (style guide & voices) with call caps, cost estimate, and the `$10.00` budget, and clicking **Start learning** finished cleanly (`/tmp/tsuzuki-neon-r6/08-r6-learn-dialog.png`).
  - **Translate** (`/n/dialogs-translate`): dialog named `Sent with claude-sonnet-5-5 on claude-api, medium effort, then gpt-6.2-sol on openai-api, medium effort after a refusal.` and the `$10.00` budget, and clicking **Start translating** finished with 2 chapters saved (`/tmp/tsuzuki-neon-r6/09-r6-translate-dialog.png`).
- **Clean shutdown:** Every `tsuzuki ui` process stopped cleanly with exit code `0` and left zero `tsuzuki.lock` files behind.

## For the owner

### What this panel is

Tsuzuki now includes a local web control panel that runs right on your Mac in your browser, using the exact same novel folders, database, and API keys as the terminal commands. You can do everything from the browser—create novels (Claude-only, OpenAI-only, or one with the other as backup), upload EPUBs or folders of chapters, fix chapter pairings, run Learn, Prepass, Eval, and Translate with live spend and Pause/Resume/Stop buttons, read chapters side by side, edit glossary terms, and build/download the EPUB or open the Markdown chapter files—and switch back and forth with the CLI whenever you like.

### How to start it

In your terminal, with your API key already exported (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, or `ant auth login` for Claude), go to the folder that holds your novels and run:

```sh
tsuzuki ui
```

It builds the UI in about a second, prints one local address (`http://127.0.0.1:4777`), and opens your browser. (If you run `tsuzuki ui` inside a single novel's folder, it opens straight to that novel. Press **Ctrl-C** once in the terminal to finish any chapters in flight and quit cleanly; press **Ctrl-C** twice to stop immediately.)

To try everything safely for $0 with made-up text in a throwaway folder first, run:

```sh
TSUZUKI_ENGINE=fake tsuzuki ui --novels /tmp/try-tsuzuki
```

### What a first session looks like

1. **Create a novel** on the home page: enter the title, folder name, language (Chinese, Korean, or Japanese), and whether to translate with Claude or OpenAI. (If you only have one provider set up, open **Settings** and set *Backup after a refusal* to **No backup**.)
2. **Import** your raw novel and fan translation by dropping an `.epub` file or picking a folder of `.txt`/`.md`/`.html` files. Your original files are never modified.
3. **Follow the highlighted "Next" step on the Pipeline page:**
   - **Align** pairs raw chapters with fan chapters (free); you can review low-confidence pairs and fix any by hand.
   - **Learn** builds the glossary, style guide, and character voices (holding back a few paired chapters to test quality).
   - **Prepass** skims the raw chapters for summaries, names, and safety checks.
   - **Eval** (optional) translates the held-out chapters blind so you can compare them side by side with the fan translation and see your real cost per chapter before paying for the whole book.
   - **Translate** shows the chapter count, estimated cost, and budget cap before you click Start. While it runs, a live panel follows you across every page with progress, spend, cost per chapter, cache hit rate, **Pause**, **Resume**, **Stop**, and a live budget box.
   - **Export** builds the EPUB (with an option to put the fan-translated chapters first), lets you download it, and shows the folder containing one Markdown file per chapter.

### What to watch out for

- **Upgrading older novel folders (created before schema 7):** If you have a novel folder from an earlier version of Tsuzuki (before schema 7), opening it in the UI or running `tsuzuki status` / `tsuzuki translate --dry-run` will refuse with a plain message asking you to run `tsuzuki export` once in that folder first so it can safely upgrade the database under the novel's lock (this spends nothing and needs no arguments).
- **Old EPUBs in `out/` may need moving aside once, and your own files are protected:** Starting at schema 7, Tsuzuki records the SHA-256 hash of every output file it writes and refuses to overwrite or delete any file in `out/`, `out/chapters/`, or `imports/` that it cannot prove it wrote, naming the file clearly. Because files written before schema 7 have no recorded hash, the first `tsuzuki export` on an upgraded novel will upgrade the database and then exit 1 naming the existing EPUB in `out/`—move that old EPUB out of the way once, and the next Build or `tsuzuki export` will write cleanly. (Similarly, if you place your own edited file at `out/<title>.epub`, Build refuses rather than overwriting it.)
- **Interrupted fallback chapters:** If you stop a Translate run after the primary provider refused a chapter and before the fallback provider answered, Tsuzuki saves the refusal so the primary is never paid twice. Until the next Translate run finishes that chapter on the fallback, status counts it as refused/needing attention, and a plain Translate rerun sends only the unasked fallback.
- **Model routes and budget caps are confirmed before spending:** The **Learn**, **Translate**, **Eval**, and Alignment **Check weak pairs** dialogs each show the exact model route(s) and budget cap before you click Start. If settings, available models, or the budget change after the dialog opened, Start refuses and re-plans automatically so you can confirm the new numbers.
- **Changing the holdout or alignment re-buys translations:** If you change how many chapters Learn holds back—or fix a chapter pairing after translating—the learned bundle changes, so already-translated chapters are set aside until Translate runs again. The Learn and Translate dialogs warn you and show the estimated re-translation cost before anything is spent.
- **EPUB Build waits while a run is active:** You cannot click **Build the EPUB** while Translate (or a terminal command) is using the novel—it refuses rather than queuing. Translate already rebuilds the EPUB as it finishes, so you usually don't need to click Build during a run.
- **Links from external websites are blocked on purpose:** Because of localhost CSRF/cross-site protection, clicking a link to `http://127.0.0.1:4777` from another website returns 403. Use your browser's address bar, a bookmark, or the link `tsuzuki ui` opens.
- **Minor UI quirks still open from earlier review:** Pressing Ctrl-C when nothing is running still prints *"Finishing the chapters in flight, then quitting"*; a finished run's end card stays visible across pages until dismissed (per browser); Learn/Prepass start dialogs don't carry a plan revision check if a second tab edits settings in the same few seconds; and the Export page's inline refusal for an unvouched EPUB still mentions `` `tsuzuki export --epub <path>` `` (the top error card says `"Export"`).
- **Single-user local security model:** The server listens only on `127.0.0.1` and has no login password—it is meant for your own Mac, not a shared machine. (Also, a local symlink swapped mid-read is an accepted single-user limit.)

### What is still unverified

- **Real Anthropic and OpenAI API calls:** Everything was verified with fake engines and a local loopback mock—no real API key was used and no real money was spent. Run `TSUZUKI_SMOKE=1 bun test tests/smoke` and a small 5-chapter test run with a low budget before running a full book.
- **Opening the exported EPUB in a GUI e-reader app:** Downloaded EPUBs were validated structurally with `@storyteller-platform/epub` (valid ZIP, title, and spine items), not opened in Apple Books or Calibre.
- **Automatic browser launch on macOS:** `tsuzuki ui` was tested headlessly with `--no-open`; the `open <url>` call was verified by code inspection.
- **Book-scale performance:** Verified on synthetic novels up to 30 chapters, not 1,000+ chapter novels or near-500 MB uploads.
