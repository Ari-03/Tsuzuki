# Tsuzuki web UI: acceptance criteria

What the architect checks when the build is finished. Each item is something the owner can see or do. Unless an item says otherwise it is checked in a real browser against `tsuzuki ui` with `TSUZUKI_ENGINE=fake`, on a synthetic book, with no API key set. Items marked **(scripted)** need an engine that misbehaves on purpose and are checked through the browser test harness or the run-manager tests.

## Starting

1. In a folder that holds novel folders, `tsuzuki ui` prints one line with the address, opens the browser, and the page lists those novels. In a novel folder it opens that novel.
2. Ctrl-C in the terminal ends the server. With a run going, the first Ctrl-C lets the chapters in flight finish and saves them before exiting; the second stops at once.
3. With no key set, the UI still opens, and every page that needs a provider says which one is missing and what to type in the terminal.

## Novels and import

4. "New novel" with a title, folder name, language and provider creates the folder with a `tsuzuki.json` that `tsuzuki status -C <folder>` accepts, and lands on the import page.
5. A folder name with a slash, `..` or a leading dot is refused with a sentence, and nothing is created.
6. Dropping an EPUB, or choosing a folder of `.txt`, `.md` or `.html` files, for the raw side and the fan-translation side imports both. The page shows the chapter count for each side, the first and last title where they are cleared to show (always for a raw side with no blocked chapter at either end; for the fan side once it is paired and checked), and lists skipped items with the reason.
7. The owner's original files are unchanged after an import (same hash).
8. Importing changed files for a side that was already used shows, on the pipeline page, that the pairing must be redone and what was learned is out of date.

## Pipeline

9. The pipeline page shows the seven steps (import, align, learn, prepass, eval, translate, export) with what each has produced, and marks exactly one as the next thing to do. Following the marked step from an empty novel to an EPUB works without the terminal.
10. Alignment shows the low-confidence pairs first; fixing one by hand is kept after running align again; the paid check asks before spending.
11. Before a translate or eval run starts, a dialog shows how many chapters it will send and the estimated cost, and warns when no budget is set. Cancelling it spends nothing.
12. A step that cannot run yet (for example translate before learn) is disabled or fails with one sentence that says what to do first. Nothing is half-started.

## Running, watching and stopping

13. While learn, prepass, eval or translate runs, a panel on every page of the novel shows progress, the model, the cache share, dollars spent against the budget, cost per chapter, the projected total and the flagged, refused, blocked and failed counts. The numbers move without reloading the page.
14. Chapters appear in a "latest" list as they are saved, with their state and cost.
15. **Pause** stops new chapters from starting; the ones in flight finish and are saved; the panel says "Paused". **Resume** continues the same run.
16. **Stop** asks for confirmation when chapters are in flight, ends the run, and says how many chapters were cut off and that they may still be billed.
17. After a stop, starting the step again translates only what is not saved yet. Chapters saved before are not sent again (the spend for them does not grow).
18. Closing the browser tab during a run does not stop it. Reopening the page shows the run where it now is. A second tab shows the same run.
19. Killing the server process mid-run loses no saved chapter. After `tsuzuki ui` is started again the pipeline page says the last run did not finish, and running the step again continues from the saved chapters.

## Money

20. The budget is the cap on the novel's total spend. A run that would cross it pauses with "the budget is reached" and the amounts; raising the budget in the panel and resuming continues the run, and the new budget is still there after a restart. **(scripted: needs an engine with a cost)**
21. A provider error about credit, a spend limit or sign-in pauses the run with the provider's message in plain words and Resume and Stop buttons. **(scripted)**
22. Spend shown in the UI equals `tsuzuki status` for the same novel, in total and per purpose. A `~` appears wherever part of an amount is an estimate.
23. Nothing the UI does can spend money without the owner having clicked a start button for that step in this session.

## Chapters and reading

24. The chapter table lists every raw chapter with its state, and the filters Done, Flagged, Refused, Blocked and Pending each show exactly the chapters `tsuzuki status` lists for that state, with one deliberate difference: a chapter whose content check flagged it is Blocked in the table as soon as the check says so, while `tsuzuki status` counts it as pending until translate reaches it and records the block. The table is the truthful one, because that chapter will never be sent. The chosen filter survives a reload.
25. The reader shows the raw text, the machine translation and, where the fan translation covers the chapter and the pair has passed its content check, the fan translation, side by side and scrolling together.
26. A flagged chapter shows its text and each problem the checks found, in words. "Redo" sends only flagged chapters again.
27. A refused chapter says which provider declined it and that this is the provider's policy. It offers one more attempt only on a set-up provider that has not refused it. **(scripted)**

## The hard rule

28. A chapter the content check flagged for sexual content involving minors, or whose check was refused, is shown as blocked in the table, with an explanation in plain language in the reader. No text of that chapter is shown, and no button anywhere sends it. **(scripted)**
29. No path through the UI sends a blocked chapter to any model: not Redo, not "send to another provider", not a new run with any option. The engine's call log in the test shows zero requests carrying that chapter after the flag. **(scripted)**
30. When a provider refuses a chapter for minors in the middle of a run, the run ends paused, and the UI shows the clearance card: which chapter, that it will not be translated, that what was learned is set aside, and three steps to continue. The steps enable in order, and after them translation continues without that chapter. The card is still there after a page reload and after a server restart, and until translation has continued, however the runs in between ended. Chapters translated before the refusal show no text and are not in the EPUB until then; afterwards the ones whose prompt did not change are back without a second paid call. **(scripted)**
31. The same card, with the matching first sentence, appears when the alignment changed, the holdout changed or raw chapters were reimported with changed text.
32. In a novel folder that was used with the fake engine, starting a step with a real provider is refused with the sentence that says to start a new folder.

## Glossary, eval, export, settings

33. The glossary page lists every entry with its rendering, kind, status and origin, can be searched, and shows the style guide, voices and example passages. An entry can be changed or added there; it is then marked as set by the owner, is still there after a reload and after learn runs again, and the next translate run uses it. An edit is refused while a run is going.
34. After an eval run its report is readable in the UI with the measured cost per chapter and the projected cost of the rest of the book, and each held-out chapter opens side by side with the fan translation.
35. Export builds the EPUB, shows where it is and how many chapters and placeholders it has, and Download saves a file that opens in an e-reader app, and is refused for a file that holds anything not cleared to show now or that is not the file its last build recorded. "Fan-translated chapters first" is remembered.
36. Settings shows each provider as ready or unavailable with the reason; lets the owner change the translate, cheap and backup models (only models with a price), the budget and chapters at once; and refuses to save while a run is going, with a sentence.

## Working with the CLI

37. While a CLI command runs on a novel, the UI shows that a terminal command is using it, stays readable, and refuses to start anything with the CLI's own "Another tsuzuki command ..." sentence. The chapter table catches up within a few seconds as the CLI saves chapters, and so does any page after a command that started and ended between two looks.
38. While the UI runs or holds a paused run on a novel, a CLI command on that novel is refused with a sentence naming the web UI. A different novel is unaffected.
39. A novel worked on in the UI can be continued with the CLI and the other way round: `tsuzuki status` and the UI agree on every count after either, apart from the early Blocked state item 24 describes.
40. Every CLI command behaves as before: the existing unit and end-to-end tests pass, and any assertion changed on purpose is listed with its reason in round3.md, round4.md, round5.md or round6.md.

## Security

41. The server listens on 127.0.0.1 only (`lsof -iTCP:<port> -sTCP:LISTEN`).
42. A request with another `Host` header, a request with another `Origin`, and a POST with no `Origin` are each answered 403 and change nothing. This holds for pages, server functions, the upload and the event stream.
43. No request can make the server read or list a path outside the library folder: a novel id with `..` or a slash is refused; an uploaded file named `../../x` lands inside the novel's `imports/` folder; the static file route answers 404 for `/../package.json`.
44. No API key appears in any response, in the page source, in `localStorage`, in a cookie or in `tsuzuki.json`, with a key variable set in the server's environment. There is no field to type a key into.
45. Chapter text containing `<script>` or an `onerror` attribute, on any side and in model output, is shown as text and runs nothing.

## Engineering

46. `bun run check` passes: lint, the UI build, both type-checks and every unit test. `bun run check:e2e` passes after the one-time browser install. Neither uses a key or the network.
47. There is no `any` type and no non-null assertion in `ui/src` or `src/app`: Biome's `noExplicitAny` and `noNonNullAssertion` report nothing, and no `biome-ignore` comment hides one.
48. `grep -rE "bun:sqlite|tsuzuki\.lock|anthropic" ui/dist/client` finds nothing: no server code reaches the browser.
49. The step builders, run controller, clearance gate and budget guard exist once. `ui/` contains no copy of pipeline logic; it reaches them only through `src/app`.
50. `ui/package.json` pins exact versions, with `@tanstack/react-start` at 1.170.0 or a later release that includes the CVE-2026-102989 fix, and `bun.lock` is committed.
