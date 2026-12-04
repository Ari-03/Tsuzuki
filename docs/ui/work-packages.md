# Tsuzuki web UI: work packages

Build order for `docs/ui/DESIGN.md`. Read that first; section numbers below refer to it. `docs/ui/ACCEPTANCE.md` is what the finished UI is checked against.

## Order and parallelism

```
Stage 1   P1 scaffold                 ║  P2 app core            (parallel)
Stage 2   P3 app runs  ║  P4 app novel operations                (parallel, after P2)
Stage 3   P5 novel views  ║  P6 chapter views  ║  P7 run manager and SSE
          (P5 after P1+P4;   P6 after P1;        P7 after P1+P3;  parallel)
Stage 4   P8 mutations (after P4+P7)  ║  P9 shell (after P5+P7)   (parallel)
Stage 5   P10 pipeline ║ P11 import+align ║ P12 chapters+reader ║ P13 glossary+eval ║ P14 export+settings
          (all after P9; P11 and P14 also after P8; P12 after P6; P13 after P5;  parallel)
Stage 6   P15 full browser flow and docs (after P10–P14)
Optional  P16 glossary editing (after P13)
```

## Rules for every package

- `bun run check` passes when the package is done (lint, UI build, both type-checks, all unit tests). From P9 on, `bun run check:e2e` passes too.
- No `any`, no non-null assertion, no casting wrappers. Let types flow from `src/core`, from zod schemas and from function returns. A JSON value from outside is `unknown` until narrowed.
- A short comment above each exported function and type saying what it is for, as in the rest of the repo. Keep comments true when code moves.
- Contract files (`src/core/*.ts`, `src/engines/engine.ts`, `src/engines/fake.ts`) are not edited. If one seems to need a change, stop and say so.
- Existing tests are not edited to make them pass, except imports of symbols this plan moves. If an existing assertion fails, the change is wrong.
- No test uses a key or the network. Engines in tests come from `tests/e2e/helpers.ts` or `createFakeEngine`.
- `ui/src/server/**` is never imported by a component. Server functions live in `ui/src/api/**`.
- Exact versions in `ui/package.json` (DESIGN section 2). Do not add a dependency this plan does not name.
- Each package owns the files it lists. Parallel packages do not edit each other's files; a sentence a page needs and `words.ts` lacks goes into that page's own `ui/src/shared/words-<page>.ts`.
- Do not commit. Leave the tree for the reviewer.

---

## P1. Scaffold, guard, server, `tsuzuki ui`

**Goal:** an empty but real app: it builds, serves on loopback, rejects foreign requests, and starts from the CLI.

**Files**

- `package.json` (root): `"workspaces": ["ui"]`; scripts `ui`, `ui:dev`, `build:ui`, `typecheck`, `check`, `check:e2e` exactly as in DESIGN section 11.
- `biome.json`: add `"!ui/dist"`, `"!**/.tanstack"`, `"!**/routeTree.gen.ts"` to `files.includes`.
- `.gitignore`: `ui/dist/`, `.tanstack/`, `routeTree.gen.ts`.
- `ui/package.json`, `ui/tsconfig.json` (the root options plus `jsx: react-jsx`, `lib` with `DOM` and `DOM.Iterable`, `types: ["bun", "vite/client"]`), `ui/vite.config.ts`, `ui/src/styles.css` (`@import "tailwindcss";`), `ui/src/router.tsx`, `ui/src/routes/__root.tsx`, `ui/src/routes/index.tsx` (a placeholder page that shows the library folder and `Bun.version` from a server function).
- `ui/src/server/runtime.ts`: `runtime()` returns the one per-process object kept on `globalThis`: `{ libraryRoot, port, engines: () => EngineProvider, fake: boolean, serverId }`. Defaults from `TSUZUKI_NOVELS` (else `process.cwd()`), `TSUZUKI_UI_PORT` (else 4777), `createEngine`, `TSUZUKI_ENGINE === "fake"`, a random id. `configureRuntime(options)` sets it before the app loads (used by `server.ts` and tests).
- `ui/src/server/library.ts`: `isNovelId(text)`, `novelDir(id)` (throws a plain sentence for a bad id or a folder without `tsuzuki.json`), `novelIds()` (direct subfolders with a `tsuzuki.json`, sorted).
- `ui/src/server/guard.ts`: `checkRequest(request, port): Response | null` (DESIGN section 7, point 2).
- `ui/src/start.ts`: `startInstance` with the guard middleware, then `createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" })`.
- `ui/server.ts`: `serve(options: { port: number; novels: string; engines?: () => EngineProvider }): Promise<{ url: string; stop(): Promise<void> }>`; `if (import.meta.main)` calls it from the environment. `Bun.serve` with `hostname: "127.0.0.1"`, `idleTimeout: 0`, `maxRequestBodySize` 500 MB; static files from `ui/dist/client` (path normalised and checked to stay inside it); everything else to the Start handler, imported through a computed path and narrowed with a type guard. Port 0 picks a free port and the guard uses the real one.
- `src/cli/commands/ui.ts` and its entry in `COMMANDS` (`src/cli/main.ts`): DESIGN section 3, "`tsuzuki ui`". Exports `resolveLibrary(values, cwd)` so the folder rule is testable.

**Tests**

- `ui/src/server/guard.test.ts`: good Host passes; foreign Host 403; foreign Origin 403; POST without Origin 403; POST with `Sec-Fetch-Site: cross-site` 403; GET without Origin passes.
- `ui/src/server/library.test.ts`: `..`, `a/b`, `.hidden`, empty and a folder without `tsuzuki.json` are refused; a CJK folder name is accepted; `novelIds` lists only novel folders.
- `src/cli/commands/ui.test.ts`: `resolveLibrary` for the four cases (`--novels`; `-C`; cwd is a novel; cwd is not).
- `ui/src/server/serve.test.ts`: after `bun run build:ui`, `serve({ port: 0, ... })` answers `/` with 200 and HTML, a request with a foreign `Host` with 403, and `/../package.json` with 404. Skips with a clear message when `ui/dist` is missing.

**Done when:** `bun run check` passes; `bun run ui:dev` and `bun run tsuzuki ui --no-open` both serve the placeholder page on 127.0.0.1 only (`lsof -iTCP:4777 -sTCP:LISTEN`); `grep -rE "bun:sqlite|tsuzuki\.lock" ui/dist/client` finds nothing.

---

## P2. App core: engines, `driveStep`, export

**Goal:** the terminal-free heart of a run, with the CLI now a thin user of it.

**Files**

- `src/app/engines.ts`: `FAKE_ENGINE_META_KEY`, `markFakeUse`, `workspaceEngines(engines, workspace)`, `ENGINE_SETUP`, `requireEngine(engines, choice, block)`, `engineReport(engines)`. Moved from `src/cli/context.ts` and `status.ts`; they take an `EngineProvider`.
- `src/app/drive.ts`: `driveStep`, `DriveOptions`, `RunMeter`, `JobOutcome`, `StepOutcome`, `JobFailure` (DESIGN section 4). The logic is `runStep`'s, unchanged: run row, metered and budget-guarded provider, controller, EPUB rebuild every 25 saved jobs and at pause and end, the clearance check before and inside `finish`, `endRun` in `finally`. An in-process pause (when `endOnPause` is false) rebuilds the EPUB as the TTY path does today. A `finish` error is rethrown with the run's failures attached so the caller can print them.
- `src/app/export.ts`: `exportBook` and `ExportOptions`, moved from `src/cli/commands/export.ts`.
- `src/app/index.ts`: the public surface.
- `src/cli/run-step.ts`: `runStep` becomes `driveStep` plus the status writer and key controls in `attach`, with `endOnPause: () => !cli.isTty`. `reportOutcome` stays.
- `src/cli/context.ts`, `src/cli/commands/*.ts`: updated imports and call sites only.
- `docs/ARCHITECTURE.md` section 1: add the `src/app/` row to the module table.

**Tests**

- `src/app/drive.test.ts` on a temp workspace and `createFakeEngine`: a user pause with `endOnPause: () => false` leaves the controller paused and `resume()` finishes the run; with `() => true` the outcome is `paused`; a `clearance-changed` pause ends the run whatever `endOnPause` says; `onJob` reports one `saved` per saved job with its mark and one `failed` per job that used up its attempts; `attach` receives the run id and its detach runs once; the run row is closed with the outcome.
- Every existing test passes without edits other than moved imports.

**Done when:** `bun run check` passes; `git diff --stat tests/` shows no changed assertion; `src/cli/run-step.ts` contains no controller, budget or clearance logic of its own.

---

## P3. App runs: `prepareRun`, `planTranslate`

**Goal:** learn, prepass, translate and eval as one typed entry point.

**Files**

- `src/app/runs.ts`: `RunRequest`, `RunOverrides`, `RunHooks`, `RunReport`, `PreparedRun`, `prepareRun` (DESIGN section 4); `planTranslate(workspace, engines, request)` returning `{ jobs, estimateUsd, refusedBefore: number[], needsPrepass: number[], choice, prompt: { rawIndex, prefix, body } | null }` for a translate or eval request, with no store write and no engine call.
- `src/cli/commands/learn.ts`, `prepass.ts`, `translate.ts`, `eval.ts`: parse flags into a `RunRequest`, call `prepareRun` inside `withWorkspace`, print `reportOutcome` and the report's `lines`. `translate --dry-run` prints from `planTranslate`.
- `src/app/index.ts`: exports.

Preconditions and their sentences stay exactly as they are ("No glossary yet. Run `tsuzuki learn` first.", the engine-unavailable sentence, and so on). The needs-prepass warning goes through `hooks.warn`.

**Tests**

- `src/app/runs.test.ts`: each command's precondition error; a `budgetUsd` override is saved to `tsuzuki.json`, and `planTranslate` saves nothing; `learn` with `holdout` saves it; a translate run on the test book finishes and `lines` names the EPUB; an eval run's `lines` names the report; `planTranslate` returns the same job count the run then executes.
- The existing CLI and e2e tests, unchanged.

**Done when:** `bun run check` passes; the four command files contain no step building.

---

## P4. App novel operations

**Goal:** the remaining commands without a terminal.

**Files**

- `src/app/novel.ts`: `createNovel(dir, { title, author, lang, provider })` (the `PROVIDERS` table moves here); `importSides(workspace, sides, { minChars })` returning per side `{ side, chapters, first, last, skipped }`; `alignNovel(workspace, engines, { overrides, reset, verify, signal })` returning what `align` returns, with the run row for `--verify` opened and closed as today.
- `src/app/export.ts`: add `exportNovel(workspace, { withHuman: boolean | null, epubPath })`, which saves a changed `withHuman` and calls `exportBook`. The caller decides about the lock, as the CLI does.
- `src/app/status.ts`: `StatusReport`, `statusReport(workspace, engines)`.
- `src/store/workspace.ts`, `src/store/index.ts`: `lockStatus(dir): { pid: number; command: string; startedAt: string; alive: boolean; own: boolean } | null`.
- `src/cli/commands/init.ts`, `import.ts`, `align.ts`, `export.ts`, `status.ts`: parse, call, print.

**Tests**

- `src/app/novel.test.ts`: `createNovel` writes both provider blocks correctly and refuses an existing folder; `importSides` on the ingest fixtures returns counts and skipped items and throws the "No chapters found" sentence for an empty folder; `alignNovel` with an override marks the group `manual`.
- `src/app/status.test.ts`: the report for a fixture novel equals what `status --json` prints.
- `src/store/workspace.test.ts`: `lockStatus` is null without a lock, `own` for this process, `alive: false` for a dead pid.

**Done when:** `bun run check` passes; `init.ts`, `import.ts`, `align.ts`, `export.ts` and `status.ts` import from `src/app` and `src/cli/context.ts` only, not from `src/knowledge`, `src/translate`, `src/ingest` or `src/store`.

---

## P5. Novel views and read functions

**Goal:** everything the non-chapter pages show, as tested plain functions and thin server functions.

**Files**

- `ui/src/server/views.ts`:
  - `novelSummary(id)`: title, language, chapter counts, translated and total after the fan translation, spend, budget, or `{ error }` when `tsuzuki.json` does not parse.
  - `pipelineView(workspace, engines)`: the seven steps with `state` (`done`, `next`, `waiting`, `stale`), a one-line summary and the numbers behind it, by the table in DESIGN section 9; `staleReason`; the last run with a `didNotFinish` flag; `fakeFolder`.
  - `alignmentView(workspace)`: groups, the weak ones, the first untranslated raw chapter.
  - `learnedView(workspace)`: glossary entries, style guide, voices, examples, whether the bundle is current.
  - `evalReports(workspace)` and `evalReport(workspace, runId)`: run records with a report file, and one report's markdown.
  - `exportView(workspace)`: EPUB name, size, time, the `withHuman` choice, counts of translated, flagged, refused and blocked chapters.
  - `settingsView(workspace, engines)`: the config, `engineReport` with `ENGINE_SETUP`, the model ids of the price table, `PRICES_AS_OF`, spend by purpose, `Bun.version`.
- `ui/src/api/library.ts`: `listNovels()`, `createNovel(input)` (zod: title, folder name passing `isNovelId`, author, lang, provider).
- `ui/src/api/novel.ts`: `getNovel(novel)` (summary, pipeline, `lockStatus`, fake flag), `getAlignment`, `getLearned`, `getEvalReports`, `getEvalReport`, `getExport`, `getSettings`. Each opens the workspace read-only with `novelDir`, calls a view, closes it.

**Tests** (`ui/src/server/views.test.ts`, built on `tests/e2e/helpers.ts`): `pipelineView` after init, after import, after align, after learn, after prepass, after translate, and after a store write that raises the generation (Learn is `stale` with the reason and is `next`); `novelSummary` for a broken `tsuzuki.json`; `evalReport` refuses a run id without a report; `settingsView` contains no key and no environment value.

**Done when:** `bun run check` passes.

---

## P6. Chapter views

**Goal:** the chapter table and the reader's data.

**Files**

- `ui/src/server/chapters.ts`:
  - `chapterRows(workspace)`: one row per raw chapter: index, title, characters, `state` (`fan`, `done`, `flagged`, `refused`, `blocked`, `pending`), `needsNotes`, `holdout`, cost, model, number of QC problems. `blocked` as soon as the notes are not clean, even with no translate row.
  - `chapterView(workspace, index, purpose)`: previous and next index; state; for `flagged` the findings through `describeFinding`; for `refused` who refused and which configured engine has not; for `blocked` the reason and **no text at all**; otherwise the raw title and text, the machine text for `purpose`, and the fan-translated chapters of the aligned pair when there is one.
- `ui/src/api/chapters.ts`: `getChapters(novel)`, `getChapter({ novel, index, purpose })`.

**Tests** (`ui/src/server/chapters.test.ts`): a fixture novel with one chapter of each state; a chapter with flagged notes and no translate row is `blocked`; `chapterView` of a blocked chapter has no `text` field on any side; an n:m pair returns all its fan-translated chapters; an index out of range throws a plain sentence.

**Done when:** `bun run check` passes.

---

## P7. Run manager and live updates

**Goal:** runs started, controlled and watched from the server process. The centre of the UI.

**Files**

- `ui/src/shared/events.ts`: `Activity`, `RunEnd`, `NovelEvent`, `TaskCommand`, and `decodeEvent(type, data): NovelEvent | null` (DESIGN section 6).
- `ui/src/server/runs.ts`: `createRunManager`, `RunManager`, `Control` (DESIGN section 5). Uses `prepareRun` with `endOnPause: () => false`. Snapshot events are throttled to one per 250 ms except on a change of `state.kind`. `manager()` returns the per-process instance on `globalThis`, built from `runtime()`, and registers the SIGINT and SIGTERM handlers once (first signal `shutdown("drain")` then exit; second `shutdown("abort")` then exit).
- `ui/src/server/sse.ts`: `sseResponse(subscribe, signal): Response`: frames events, sends `: ping` every 5 s, unsubscribes on abort or cancel.
- `ui/src/routes/api/novels/$novel/events.ts`: the GET server route.
- `ui/src/api/schemas.ts`: zod schemas for `RunRequest` and `Control`, checked against the `src/app` types with `satisfies`.
- `ui/src/api/runs.ts`: `startRun({ novel, request })`, `controlRun({ novel, control })`, `planRun({ novel, request })` (calls `planTranslate`, read-only).

**Tests**

- `ui/src/server/runs.test.ts`, with the test book and fake engines that take 30 ms and report a cost:
  1. `start` resolves with a live activity; a second `start` rejects with "already going"; `tsuzuki.lock` holds this pid and the web-UI command name.
  2. With a lock file naming another live pid, `start` rejects with the store's "Another tsuzuki command" sentence.
  3. Pause: events go `running`, `draining`, `paused`; chapters in flight are saved; the lock is still held.
  4. Resume finishes the same run id; `end` is `finished`; the lock is gone.
  5. Stop: `end` is `stopped`, aborted chapters are counted, the lock is gone; a new `start` translates only the unsaved chapters.
  6. A budget below the first reserve pauses with reason `budget`; `control({ action: "budget" })` then `resume` continues; the new budget is in `tsuzuki.json` after the end.
  7. A scripted refusal naming minors: `end` is `paused` with `clearance-changed`; the chapter's notes are flagged; `loadLearned()` is no longer current; a new translate `start` rejects with the stale-bundle sentence; learn then prepass then translate complete, and the flagged chapter is `blocked`.
  8. A failed precondition (translate before learn) rejects `start` and leaves no lock.
  9. `task` holds the lock while `fn` runs, releases it when `fn` throws, and `start` during a task is refused.
  10. `shutdown("drain")` resolves with every run paused and no lock file left.
  11. A fake-marked folder refuses a real provider.
  12. A `job` event per saved chapter, with its mark and raw index.
- `ui/src/server/sse.test.ts`: `hello` is the first frame; frames parse back through `decodeEvent`; the heartbeat arrives (with a short interval injected); aborting the request removes the listener.

**Done when:** `bun run check` passes; with `TSUZUKI_ENGINE=fake bun run ui:dev`, `curl -N http://127.0.0.1:4777/api/novels/<id>/events` prints `hello`, and a `startRun` posted from the placeholder page's console produces `snapshot`, `job` and `end` lines.

---

## P8. Mutations: upload, align, export, settings

**Goal:** every change that is not a run.

**Files**

- `ui/src/server/uploads.ts`: `saveUpload(dir, side, files)`: base names only, the five extensions, duplicates refused by name, written to `imports/<side>.tmp` and swapped in; returns the path to hand to `importSides` (`book.epub` or the folder).
- `ui/src/routes/api/novels/$novel/import.ts`: POST multipart (`raw`, `human`, `minChars`), inside `manager().task(novel, "import", ...)`, returns the `importSides` result as JSON.
- `ui/src/routes/api/novels/$novel/epub.ts`: GET, streams `workspace.paths.epub` with `content-disposition: attachment`; 404 when it does not exist.
- `ui/src/api/tasks.ts`: `saveAlignment({ novel, overrides, reset, verify })` (task `align`, signal passed to `alignNovel`), `buildEpub({ novel, withHuman })` (a task only when the choice changes), `saveSettings({ novel, settings })` (task `settings`; `settings` is the editable part of `NovelConfig`: the three model blocks, budget, concurrency; saved through `workspace.saveConfig`).

**Tests**

- `ui/src/server/uploads.test.ts`: `../../x.txt` lands as `x.txt` inside the side's folder; `.pdf` is dropped and reported; two files with one base name are refused; a second upload replaces the first; an EPUB is stored as `book.epub`.
- `ui/src/server/tasks.test.ts`: an upload of the fixture folder imports the expected chapter count; `saveSettings` with an unpriced model is refused with the config error and leaves the file alone; `saveSettings` during a run is refused; `buildEpub` writes the EPUB and remembers `withHuman`; `saveAlignment` with an override is visible in `alignmentView`.

**Done when:** `bun run check` passes.

---

## P9. Shell: layout, library page, live run panel, words

**Goal:** the frame every page sits in, and the first usable screen.

**Files**

- `ui/src/shared/words.ts`: every owner-facing sentence in DESIGN section 10 and the pause texts of section 9, as functions of the data: `pauseText(reason)`, `stateText(snapshot)`, `countsText(snapshot)`, `endText(end)`, `blockedText(reason)`, `refusedText(view)`, `flaggedText(count)`, `staleText(reason)`, `lockText(lock)`, `usd(value, estimate)`. No sentence mentions a CLI command.
- `ui/src/components/`: `Button`, `Badge`, `Card`, `Dialog` (the native `<dialog>`), `Field`, `Table`, `Banner`, `Prose` (paragraphs from plain text, with a `lang` attribute), `Markdown` (`react-markdown` 10.1.0 with `remark-gfm` 4.0.1, raw HTML off).
- `ui/src/routes/__root.tsx`: document, styles, the fake-engine banner.
- `ui/src/routes/index.tsx`: the library page with the new-novel form (DESIGN section 9).
- `ui/src/routes/n/$novel/route.tsx`: the novel layout: loader `getNovel`, side navigation, lock banner (refreshing every 5 s while it shows), `NovelEvents` provider, `RunPanel`.
- `ui/src/components/novel-events.tsx`: `useNovelEvents()`: one `EventSource`, the current `Activity`, the last `RunEnd`, the last 50 feed items; calls `router.invalidate()` as DESIGN section 6 says.
- `ui/src/components/run-panel.tsx`: the live panel, its paused variants, the end card with the report's lines and failed jobs, the stop confirmation.
- `ui/src/routes/n/$novel/index.tsx`: a placeholder until P10.
- `ui/e2e/harness.ts`: `startApp()`: a temp library, `serve({ port: 0, engines })` with the scripted fake engines of `tests/e2e/helpers.ts` (a delay and a cost per call), a `chromium` page; `makeNovel(stage)` builds a fixture novel up to a pipeline stage through `src/app`; teardown.
- `ui/e2e/shell.e2e.ts`.

**Tests**

- `ui/src/shared/words.test.ts`: every function, including each `PauseReason` kind, each engine error kind that pauses, both blocked reasons and each clearance reason of ARCHITECTURE section 10.
- `ui/e2e/shell.e2e.ts`: the library lists a fixture novel; creating a novel lands on its page and the folder has a `tsuzuki.json`; a bad folder name shows an error; with a run started through the manager the panel shows progress and spend and its counts change without a reload; Pause shows "Paused", Resume continues, Stop asks for confirmation and ends the run; no page error is logged.

**Done when:** `bun run check` and `bun run check:e2e` pass; the page is usable at 1280 px and 1024 px wide, in light and dark.

---

## P10. Pipeline page and start dialogs

**Files:** `ui/src/routes/n/$novel/index.tsx`; `ui/src/components/pipeline.tsx`; `ui/src/components/start-dialogs.tsx` (learn, prepass, eval, translate; the translate and eval dialogs call `planRun` as the fields change, debounced); `ui/src/components/clearance-card.tsx`; `ui/e2e/pipeline.e2e.ts`.

**Behaviour:** DESIGN section 9 "Pipeline" and section 10 "The clearance pause". Exactly one step is marked next. A step's button is disabled while the novel is busy (own activity or an outside lock) and says why. A start error is shown in the dialog and the dialog stays open. The last run line says "did not finish" for a run without an outcome and warns that calls in flight may still be billed.

**Tests** (`pipeline.e2e.ts`): on a novel at each stage the right step is next; the translate dialog shows the job count and estimate and the no-budget warning; starting learn, then prepass, then translate from the page completes each; the scripted minors refusal produces the clearance card, its three steps enable in order, and after them the translation continues with the chapter shown as blocked.

**Done when:** both checks pass.

---

## P11. Import and alignment pages

**Files:** `ui/src/routes/n/$novel/import.tsx`; `ui/src/routes/n/$novel/align.tsx`; `ui/src/components/drop-zone.tsx`; `ui/e2e/import.e2e.ts`.

**Behaviour:** DESIGN sections 8 and 9. The drop zone accepts dropped files, a file picker and a folder picker. The result names chapter counts, first and last titles and skipped items. The alignment page filters to weak pairs by default, fixes a pair with a four-number form, resets after a confirmation, and confirms the paid check with the budget shown.

**Tests** (`import.e2e.ts`): uploading the fixture folders (Playwright `setInputFiles`) for both sides shows the counts and the pipeline moves to Align; uploading an EPUB works; a `.pdf` is listed as skipped; fixing a pair shows it as set by hand; the weak-pair check on the fake engine marks pairs as checked.

**Done when:** both checks pass.

---

## P12. Chapter table and reader

**Files:** `ui/src/routes/n/$novel/chapters/index.tsx` (the filter and search are validated search params); `ui/src/routes/n/$novel/chapters/$index.tsx`; `ui/src/components/reader.tsx`; `ui/e2e/chapters.e2e.ts`.

**Behaviour:** DESIGN section 9 "Chapters" and "Reader", section 10 for blocked, refused and flagged. "Redo flagged chapters" and "Redo this chapter" start `translate` with `retryFlagged` and `onlyFlagged` (and the chapter as the range), so only flagged chapters are sent; "Send to <engine>" starts it with `retryRefused`. Columns scroll together; empty columns collapse; the raw column sets `lang`.

**Tests** (`chapters.e2e.ts`): each filter shows its count and rows; the filter survives a reload; the reader shows raw, machine and fan text for a paired chapter and the problems of a flagged one; a blocked chapter shows the explanation, no chapter text and no button; a refused chapter shows the send button only when a second engine is ready.

**Done when:** both checks pass.

---

## P13. Glossary and eval pages

**Files:** `ui/src/routes/n/$novel/glossary.tsx` (tabs: glossary, style guide, voices, examples; search and filters in the browser); `ui/src/routes/n/$novel/eval.tsx`; `ui/e2e/learned.e2e.ts`.

**Behaviour:** DESIGN section 9. Read-only. The eval page lists reports newest first, renders the chosen one with `Markdown`, links each held-out chapter to the reader with the eval translation selected, and has the eval start dialog from P10 (or its own copy of the button until P10 lands; both call `startRun`).

**Tests** (`learned.e2e.ts`): the glossary shows the fixture's two locked terms and filters by search; the style guide tab shows the file's text; after an eval run the report renders with its table and a chapter link opens the reader on the eval text.

**Done when:** both checks pass.

---

## P14. Export and settings pages

**Files:** `ui/src/routes/n/$novel/export.tsx`; `ui/src/routes/n/$novel/settings.tsx`; `ui/e2e/settings.e2e.ts`.

**Behaviour:** DESIGN section 9. Export: the remembered choice, Build, the file's facts, Copy path, Download. Settings: provider status with the setup sentence, the three model blocks limited to priced models, budget with "no cap", chapters at once, spend by purpose, server facts. Save errors show the config's own message.

**Tests** (`settings.e2e.ts`): building the EPUB shows its size and the download returns a file starting with the ZIP signature; toggling "fan-translated chapters first" changes the chapter count and is remembered after a reload; saving a budget shows it on the pipeline page; with the harness's second engine marked unavailable the page shows the reason and the setup sentence; the page source and every response of the session contain no `sk-` and no value of a key variable set in the test environment.

**Done when:** both checks pass.

---

## P15. Full browser flow and documentation

**Files**

- `ui/e2e/flow.e2e.ts`: one test from an empty library to a downloaded EPUB: create, upload both sides, align, learn, prepass, eval, translate with a pause, a resume and a stop, run again, export, download. Then: a cross-origin POST to a server function and to the upload route is refused; a second browser context opened mid-run shows the same run; with a lock file planted for a live foreign pid the page shows the terminal banner and a start is refused.
- `README.md`: a "Web UI" section (start it, the library folder rule, keys, the fake engine, what it does not do), and the tests section gains `check:e2e` and the browser install line.
- `docs/OVERVIEW.md`: replace "It is a terminal tool. There is no web app" with two sentences on `tsuzuki ui`.
- `docs/ARCHITECTURE.md`: section 2 gains the `ui` command; section 13 drops "a web UI" from the deferred list and points to `docs/ui/DESIGN.md`.

**Done when:** both checks pass from a fresh clone after `bun install` and the browser install; every item of `docs/ui/ACCEPTANCE.md` can be checked by following its text.

---

## P16 (optional). Glossary editing

Only if the owner wants it in this round; the UI is complete without it.

**Files:** `ui/src/server/glossary.ts`: `saveGlossaryEntry(workspace, entry)` and `deleteGlossaryEntry(workspace, source)`. Both read `learned/glossary.json`, change one entry, validate the whole glossary, and write the file atomically. A saved entry always gets `origin: "manual"`. Only a `manual` entry can be deleted. Neither touches `meta.learned_generation` or calls `saveLearned`. `ui/src/api/tasks.ts`: the two server functions as `glossary` tasks (so they fail during a run). `ui/src/routes/n/$novel/glossary.tsx`: an edit dialog (rendering, status, also-accepted renderings, other source forms, kind, gender, note, allow short) and "Add a term".

**Tests:** editing a `human` entry makes it `manual` and keeps its counts; the bundle's stamp is unchanged, for a current and for a stale bundle; a stale bundle rebuilt by learn keeps the edited entry; deleting a non-manual entry is refused; an edit during a run is refused with the busy sentence; a browser test edits a rendering and sees it after a reload.

**Done when:** both checks pass.
