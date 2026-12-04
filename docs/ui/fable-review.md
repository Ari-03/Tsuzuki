# Tsuzuki web UI: Fable independent review

Reviewed: branch `feat/web-ui` at `2e85117`, on 2026-12-04. Written before opening `round3.md`, `round4.md` or any review notes; the last section was added after reading them.

## Verdict: READY WITH FIXES

The panel does the whole job from the browser, and it holds its safety rules. I found no blocker. Five should-fix items are small, and four of them are about what the owner is told before or while money is spent.

## What I ran

| Check | Result |
|---|---|
| `bun run check` | Passed: lint, UI build, both type-checks, 783 unit tests, 0 failed, 2 skipped |
| `bun run check:e2e` | Passed: 46 browser tests in 9 files, 0 failed |
| Real server | `TSUZUKI_ENGINE=fake tsuzuki ui --port 4991 --no-open` over a throwaway library in the scratchpad, driven with playwright-core |
| Full flow in the browser | Create novel, upload 30 raw and 10 fan files, pair, learn, prepass, eval, translate, chapter table, reader (machine, fan and eval columns), redo one flagged chapter, build, download. No page error and no console error on any of these |
| CLI agreement | `tsuzuki status -C fable-test` gave the same counts and spend as the UI (0 done, 20 flagged, 0 refused, 0 blocked, 0 pending; $0.00) |
| Listener | `lsof` shows `127.0.0.1:4991` only |
| Guard, by `curl` | Wrong `Host` 403; foreign `Origin` 403; POST without `Origin` 403; POST with `Sec-Fetch-Site: cross-site` 403; `/../package.json` and its encoded forms 404; novel ids `../../x` and `.hidden` 404 with a sentence; every response carries `frame-ancestors 'none'` and `X-Frame-Options: DENY`; no CORS header, no cookie |
| Download | A valid ZIP with 24 entries, named `fable-test.epub` |
| Ctrl-C | SIGINT to the launcher and server: both exited, the port was freed, no `tsuzuki.lock` was left |

Not exercised live: pause, resume, stop and the budget pause (the built-in fake engine answers at once and costs $0), and the clearance card. The browser suite covers them with a slow, priced, scripted engine, and I read those tests.

## 1. Was the right thing built?

Yes. Every step the owner listed has a page or a dialog, the pipeline page marks one next step, and following it from an empty library to an EPUB needs no terminal. The run panel shows spend against the budget, cost per chapter, the expected total and the cache share on every page of the novel, with Pause, Resume, Stop, a budget field and a concurrency control. Claude and OpenAI are each selectable per novel and per run. The wording is plain and the pages are quiet.

The UI and the CLI share one implementation. `ui/` reaches the pipeline only through `src/app`, and I found no copy of pipeline logic in it.

Nothing was built that the owner did not ask for. The things left out (section 12 of DESIGN) are the right ones to leave out.

The gaps are in the findings below: Markdown output is invisible in the UI (F1), and three places understate or hide what a paid action will do (F2, F3, F4).

## 2. Is it sound?

Yes, for the invariants I was asked to check.

- **Nothing blocked or stale is shown, exported or sent.** Text reaches a view only through the store's release reads, each view is one snapshot, and a blocked chapter's view carries no title or text. The EPUB is served from the bytes that were hashed against its manifest. `driveStep` wraps every provider in the clearance gate and ends every run with `withdrawUnreleased`.
- **Paid calls.** Every start is a POST behind the guard. Translate and eval carry the plan's revision and are planned again under the lock. All runs go through the one controller, so budget, pause and stop apply, including during learn's and eval's finishing calls.
- **Localhost and containment.** Loopback bind, Host and Origin checks, no CORS, no path from the browser, upload names reduced to base names.
- **One lock per novel.** Runs and tasks both take `tsuzuki.lock`; reads take none.

## Findings

Severity: blocker, should-fix, simplify, nit. There are no blockers.

### Should-fix

**F1. The UI never mentions the Markdown output.** *Addressed in round 5.* `ui/src/routes/n/$novel/export.tsx`, `ui/src/shared/words-export.ts`; written by `src/app/export.ts:303`.
The owner asked for "EPUB and Markdown output". Every build and every translate run writes `out/chapters/NNNN.md`, but no page says so or shows where. Scenario: the owner finishes a book in the browser, wants the Markdown chapters, and finds only "Build the EPUB", an EPUB path and Download. Fix: one line on the Export page with the folder path, its file count and a Copy path button.

**F2. The Learn dialog names the wrong price.** *Addressed in round 5.* `ui/src/components/start-dialogs.tsx:219-220`; `src/knowledge/learn.ts:235`; `src/app/runs.ts:280-281`.
The dialog shows "Model: claude-haiku-5-5" only. Learn also calls the translate model for the style guide and voices. In my run `tsuzuki status` listed `learn claude-api claude-sonnet-5-5 1 calls` next to the haiku calls. Scenario: the owner sets the translate model to an Opus-class model at high effort, reads "haiku, low effort" in the dialog, and learn's last calls bill at the expensive rate. Fix: show both models, as Settings already describes them.

**F3. "Learn again" does not say what a changed holdout costs.** *Addressed in round 5.* `ui/src/shared/words-pipeline.ts:260-266`, `ui/src/components/start-dialogs.tsx:174-185`.
ADR 0002 records that a changed holdout changes the learned bundle, so no row restamps and every translated chapter is bought again. The dialog offers the field on a finished novel with only "Keep back from 0 to 9". Scenario: 300 chapters are translated; the owner opens Learn again, changes 8 to 5 and starts; all 300 translations are set aside. The Translate dialog does show the count and cost before the second payment, so no money moves unseen, but the reading copy and the EPUB are gone until then. Fix: when the field differs from the recorded holdout and translations exist, say so in the dialog.

**F4. The paid pair check has no live cost and no pause.** *Addressed in round 5.* `ui/src/components/run-panel.tsx:395-423`, `ui/src/server/tasks.ts:132-160`.
"Check weak pairs" is a task, so the panel shows "Working" and Stop. It is under the budget guard and it asks first, but while it runs the owner sees no spend, and cannot pause or change the budget. The owner's rule was to see the cost live and be able to pause, stop and resume. The amount is small (the cheap model, weak pairs only), which is why this is not a blocker. Fix: either show the novel's spend in the task line while it runs, or state in the confirmation that this check can only be stopped.

**F5. "Every step is done" while every chapter is flagged.** *Addressed in round 5.* `ui/src/server/views.ts:314-316`, `ui/src/shared/words-pipeline.ts:68-69`.
Translate is `done` when nothing is pending. In my run the page read "Every step is done" over "0 done · 20 flagged". That was the fake engine, but the rule is the same with a real one. Scenario: a run ends with 40 flagged and 6 refused chapters; the pipeline shows a green tick and no next step, and the only way to Redo is to know that the button appears on the Chapters page under the Flagged filter. Fix: when flagged or refused chapters remain, say so on the Translate step and link to that filter.

### Nits

**F6. Cross-site GETs are answered.** *Addressed in round 5.* `ui/src/server/guard.ts:28-33`.
The guard checks `Sec-Fetch-Site` only for POST. `curl -H "Sec-Fetch-Site: cross-site" /api/novels/fable-test/epub` returned 200 with the file, and the event stream answered too. A browser will not let another origin read either, since there is no CORS header, so nothing leaks today. Refusing a GET to `/api/` or `/_serverFn/` whose `Sec-Fetch-Site` is `cross-site` costs three lines and removes the reliance on that.

**F7. An unlocked read can write.** *Addressed in round 5.* `src/store/db.ts:195-215`, reached from `readNovel` in `ui/src/server/library.ts:83-90`.
`openStore` creates the database when it is missing and migrates an older schema. So a GET of a page for a novel last used by an older Tsuzuki migrates it without the lock, while a CLI command may hold it. DESIGN section 7 says GET never changes anything. Scenario: the owner updates Tsuzuki, starts a CLI translate on an old folder and opens the UI on it. Low odds; say so in DESIGN or open read-only in `readNovel`.

**F8. An unknown novel answers 500.** *Addressed in round 5.* `ui/src/routes/n/$novel/route.tsx:26-32`.
`/n/nope` renders a good sentence but the status is 500 and the browser console logs an error. It should be 404.

**F9. Small wording slips.** *Partly addressed in round 5: the comment.*
- `ui/src/server/runs.ts:421-423`: Ctrl-C with nothing running prints "Finishing the chapters in flight, then quitting."
- `ui/src/shared/words-glossary.ts:69`: an empty glossary says "No entry matches. Try fewer letters, or clear the filters." with no filter set.
- `ui/src/server/runs.ts:41-45`: the comment says a rejected start leaves "no run recorded", but `driveStep` records the run before `build` (`src/app/drive.ts:125`), so a `build` that throws leaves a run row with outcome `error`.

**F10. The end card follows the owner everywhere.** *Open.* `ui/src/components/run-panel.tsx:86-88`, `ui/src/components/novel-events.tsx:37-55`.
A finished run's card sits above every page, the reader included, until dismissed, and the dismissal lives in one browser's `localStorage`. A second browser or a private window shows it again. Consider dropping a `finished` card on its own after the first navigation and keeping only stopped, paused and error cards.

**F11. Learn and prepass starts carry no confirmed revision.** *Open.* `ui/src/api/schemas.ts:48-53`.
Translate and eval are refused when the plan moved; learn and prepass start on whatever `tsuzuki.json` holds at that moment. Scenario: a second tab removes the budget, and within the three-second poll the first tab starts a prepass that its dialog showed as capped. The window is small and the two-tab case is rare, so this is a note, not a request.

## Simplifications I recommend

**S1. One planned-start dialog, not three.** *Deferred.* `ui/src/components/start-dialogs.tsx:370`, `ui/src/components/reader.tsx:287`, `ui/src/routes/n/$novel/eval.tsx:243`.
Three components each plan a run, show the plan and start with `confirmed`. Two of them are both named `StartDialog`. One component with a "fields" slot would remove about 150 lines and one source of drift in what a confirmation shows.

**S2. Use the router's `Link`.** *Addressed in round 5.* `ui/src/routes/n/$novel/route.tsx:118-140`, `ui/src/components/pipeline.tsx:256-282`.
`NavLink` and `PageLink` re-implement click handling because "pages are added package by package". Every page now exists, so typed `Link`s can replace both, and a renamed route then fails to compile.

**S3. The symlink defence is larger than its threat.** *Open.* `ui/src/server/library.ts:28-66`, `src/core/fs.ts:27-67`.
A list of twelve managed entries is checked for links on every request, and reads go through `realpath`. ADR 0002 itself says only the owner can plant such a link. I would keep `readInside` on the two paths that serve bytes to the browser (the EPUB and the eval record) and drop the `MANAGED` scan. This is a judgement call; the code is correct as it stands.

**S4. Write down the size.** *Open.* `ui/src` is 11,767 lines without tests, of which 3,650 are the ten `words*.ts` files. That is a lot for a single-user local panel. It is coherent, and the sentences are tested, so I would not cut it now. I would stop adding to it: most of the weight came from making each sentence state-exact, and further rounds of that will cost more than they return.

## Compared with the reviewers' notes

Read after the findings above were written.

**Different ground.** Rounds 3 and 4 (U20 to U50) are almost all about one invariant: text that lost clearance must not be shown, exported, scored or left in a file, and two reads or two writes must not mix states. They went far deeper there than I did: the prompt-hash restamp, the EPUB manifest, `store.snapshot`, withdrawal, the lock reclaim. I checked that boundary by reading the release reads and the tests, found no hole in it, and did not try to repeat their adversarial work. Their "known limits" (the `readInside` race, the three-way lock instant, Build refused and not queued) match what I saw and I agree they are acceptable for a single-user local tool.

**What they did not cover.** None of F1 to F5 appears in either round. The reviewers tested whether the panel is safe; nobody asked whether the owner is told enough. Markdown output missing from the UI (F1), the Learn dialog naming only the cheap model (F2), the pair check with no live cost (F4) and "Every step is done" over flagged chapters (F5) are all product gaps, not boundary holes.

**One overlap.** Round 3's note to the owner, item 1, says a changed pairing or holdout re-buys every translated chapter, and that "the dialog shows the count and cost before anything is spent". That is true of the Translate dialog. My F3 is the step before it: the Learn dialog, where the holdout is changed, says nothing, and the translations are already set aside by the time the Translate dialog shows the bill.

**Where I disagree in emphasis.** Each round answered a finding by adding a rule, a sentence and a test. That was right for the hard rule. It also produced S3 and S4: a symlink defence the ADR itself says only the owner can trigger, and 3,650 lines of state-exact wording. A fifth round of the same kind would add more of both. The remaining work is the short list in F1 to F5, not another boundary pass.

## Addressed in round 5

F1 to F8 and S2 are fixed, with tests, and the comment F9 names is corrected; [round5.md](round5.md) says what changed for each. An old novel now refuses unlocked opens with a sentence naming `tsuzuki export` (F7), and the pair check is an `align` run with live spend, Pause and the budget (F4). Still open: F9's two sentences, F10, F11, S3 and S4. S1 is deferred: it changes no behaviour, and this round changed what two of the three dialogs show.
