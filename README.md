# Tsuzuki

Tsuzuki (続き, "continuation") picks up an English translation of a Chinese, Korean or Japanese web novel where the fan translation stopped. It learns names, style and character voices from the chapters the human translator finished, then translates the remaining raw chapters with Claude or OpenAI. You get one markdown file per chapter and an EPUB that is rebuilt as chapters arrive.

`docs/OVERVIEW.md` explains it in plain language. `docs/BRIEF.md` has the requirements and `docs/ARCHITECTURE.md` has the design. Everything can be done in the terminal or in a local web page (see "Web UI").

## Setup

Tsuzuki needs [Bun](https://bun.sh). In the Tsuzuki folder, run:

```sh
bun install
bun link      # once; gives you the `tsuzuki` command used below
```

Without `bun link`, run `bun run tsuzuki <command> -C <novel folder>` from the Tsuzuki folder instead. Every command takes `-C <novel folder>` (default: the current folder) and `--help`.

Set up at least one provider. Neither is required, and you do not need both. A key is set in the terminal before running a command, e.g. `export ANTHROPIC_API_KEY=...`:

- **Claude (`claude-api`)**: run `ant auth login`, or set `ANTHROPIC_API_KEY` from the Console organization linked to your Claude plan.
- **OpenAI (`openai-api`)**: set `OPENAI_API_KEY` from the API organization linked to your ChatGPT plan.

The defaults translate with Claude and retry a refused chapter once on OpenAI. If OpenAI is not set up, refusals are simply not retried. `tsuzuki status` shows which engines are usable.

To run on OpenAI only, create the novel folder with `--provider openai`:

```sh
tsuzuki init my-novel --lang zh --title "My Novel" --provider openai
```

That writes `gpt-6.2-sol` for `translate`, `gpt-6-luna` for `cheap` and Claude Sonnet as the refusal fallback into `tsuzuki.json` (skipped until Claude is set up, as OpenAI is for a Claude folder). `--provider claude` is the default. For a folder you already created, change the `translate` and `cheap` blocks in its `tsuzuki.json` by hand. If a command needs an engine that is not set up, the error names the key to set and the block that asked for it.

The Claude models are `claude-sonnet-5-5` (default), `claude-opus-5-5` and `claude-haiku-5-5` (default for `cheap`).

To try every command with no keys, set `TSUZUKI_ENGINE=fake`: a fake engine answers every call with made-up text at $0, so use a throwaway novel folder. Its first engine call marks the folder as fake, and real-engine commands refuse to run in it afterwards (its content checks are fake), so start a new folder with `tsuzuki init` once you have keys. In a fake run every chapter comes back QC-flagged and the eval scores are the lowest possible; that is the made-up text, not a fault.

## A new novel, start to finish

```sh
tsuzuki init my-novel --lang zh --title "My Novel"          # creates my-novel/tsuzuki.json (add --provider openai for OpenAI only)
cd my-novel
tsuzuki import --raw ~/novel/raw.epub --human ~/novel/fan-tl/  # an EPUB or a folder of .txt/.md/.html
tsuzuki align                    # pairs raw and human chapters; --show lists them, --set fixes one (kept until --reset)
tsuzuki learn                    # content check, then glossary, style guide, examples, voices (last 8 pairs held out; --holdout <n> is saved)
tsuzuki prepass                  # summary, terms and content flags for each raw chapter
tsuzuki eval                     # translates the held-out chapters blind; writes eval/report-<run>.md
tsuzuki translate --dry-run      # job count, estimated cost and the first prompt; no calls
tsuzuki translate --budget 60    # translates everything after the human translation
tsuzuki export --with-human      # rewrites out/chapters/*.md and the EPUB, fan translation first (remembered)
tsuzuki status                   # counts, spend, flagged chapters, engines
```

Every raw chapter gets a content check (the prepass notes call) before anything else sees it; `learn` and `align --verify` check the chapters they need themselves. A chapter flagged for sexual content involving minors, or whose check the model refused, is never sent anywhere and shows up as a one-line placeholder in the EPUB. When a provider refuses any request because it names minors, every chapter that request carried is flagged, so is any other chapter with exactly the same text, and that request is never sent again.

Read the eval report before translating the whole book. It shows the measured cost per chapter, the projected cost of the rest, QC findings, and how close the output is to the human translation. Run `eval` again with `--model` or `--effort` to compare settings.

If a chapter that was already used to learn or take notes from becomes unsendable later (a provider refuses it for minors, or you reimport changed text, fix the alignment or change the holdout), the run stops:

```
translate paused: raw chapter 212 was flagged for sexual content involving minors. What was learned and noted before that is out of date and is not sent. Run `tsuzuki learn`, then `tsuzuki prepass`, then run this command again.
```

Run `tsuzuki learn`, then `tsuzuki prepass`, then the command again. `learn` keeps the holdout you last gave it with `--holdout` (it is saved in `tsuzuki.json`), so the split does not change. Both replay saved replies, so the rebuild costs little or nothing. `tsuzuki status` says whether the learned data is current. Glossary entries you added or edited by hand survive the rebuild only when their `"origin"` is `"manual"`.

To resume after a pause, a stop or a crash, run the same command again. Finished chapters are saved the moment they finish and are skipped next time. `translate --retry-flagged` retranslates only the chapters QC flagged. A chapter the providers refused stays refused and is not sent again, unless you run `translate --retry-refused`: it sends each refused chapter only to the `translate` or `fallback` engine (after any `--engine`) that has not refused it yet, for example once you have set up the second provider. A chapter blocked for minors, or whose content check was refused, is never sent under any flag. `translate --retry-refused --dry-run` lists the chapters it would send again.

`export --with-human` is remembered in `tsuzuki.json` (`"export": { "withHuman": true }`), so a bare `export` and the EPUB that `translate` rebuilds keep the fan-translated chapters first. `export --no-with-human` goes back to machine-translated chapters only. Both flags save the choice, so they wait their turn like `translate`: they fail while another command is running in the folder.

An EPUB item with under 200 characters of text (a cover or title page, usually) is skipped on import; `import --min-chars <n>` changes that.

## Web UI

`tsuzuki ui` opens a control panel in your browser for the same novel folders. It does everything the commands above do, with buttons: create a novel, upload the raw novel and the fan translation, pair the chapters, run learn, the prepass, the eval and translate, watch a run and pause, resume or stop it, read chapters side by side, change glossary terms, build and download the EPUB, and change models and the budget.

```sh
cd ~/novels        # the folder that holds your novel folders
tsuzuki ui         # prints "Tsuzuki is running at http://127.0.0.1:4777 (Ctrl-C to quit)" and opens it
```

- **Which novels it shows.** Every folder with a `tsuzuki.json` directly inside the library folder. The library folder is `--novels <dir>` when given; else the folder that holds `-C <novel folder>`; else the current folder. Started inside a novel folder, it uses the folder above and opens that novel. `--port <n>` picks another port (default 4777); `--no-open` skips opening the browser.
- **Keys.** The page has no key field. The server reads the same keys the commands do (`ANTHROPIC_API_KEY` or `ant auth login`, `OPENAI_API_KEY`) from the terminal it was started in. The Settings page shows each provider as ready or unavailable and what to type. After setting a key, quit with Ctrl-C and start `tsuzuki ui` again (an `ant auth login` is picked up by the next run without a restart).
- **Trying it with no keys.** `TSUZUKI_ENGINE=fake tsuzuki ui` works as with the commands: made-up text at $0, so use a throwaway library folder. Every page shows a banner while it is on.
- **Stopping.** Ctrl-C once lets the chapters in progress finish and saves them, then quits. Twice stops at once. Closing the browser tab stops nothing: the run belongs to the server, and reopening the page shows it where it is. If the server is killed mid-run, saved chapters stay; start the step again to continue.
- **With the commands.** One thing at a time per novel. While a terminal command works on a novel, the page shows that and starts nothing; while the page runs or holds a paused run, commands on that novel say the web UI is using it. Everything the page does is in the novel folder, so `tsuzuki status` and the page agree, and you can switch between them at any point.
- **Importing.** You drop files or a folder onto the page and they are copied into `<novel>/imports/raw` or `<novel>/imports/human`; your originals are only read. Only `.epub`, `.txt`, `.md`, `.html` and `.htm` files are used.
- **Safety.** It listens on 127.0.0.1 only and refuses requests from other web pages. It has no login, so anyone who can run programs as you on this Mac can use it, as they could the commands.

The page does not: pick files by path or browse folders on disk (it uploads), run the whole pipeline with one click, rebuild on its own after a clearance pause, edit the style guide, voices, examples or `tsuzuki.json` as text, edit a translated chapter, set a custom EPUB path (`export --epub`), draw charts, work from another computer, or show live progress of a run started in the terminal (it shows that the novel is busy and refreshes every few seconds). The design is in `docs/ui/DESIGN.md`.

## Status line and keys

learn, prepass, translate and eval show a live status line on stderr: progress, engine and model, cache hit share, spend against the budget, cost per chapter, projected total, and flagged/refused/blocked/failed counts. A `~` before a dollar amount means part of the spend is an estimate.

| Key | Action |
|---|---|
| `p` | Pause: no new chapters start; chapters in flight finish and are saved |
| `r` | Resume |
| `s` | Stop: abort chapters in flight (asks for a second `s` when any are running). The provider may still bill an aborted call |
| `b` | Set a new budget: type the amount, Enter to apply, Esc to cancel |
| `+` / `-` | More or fewer chapters in flight |
| Ctrl-C | Once pauses, twice stops |

Pause drains in-flight calls instead of aborting them, because an aborted request can still be billed. Without a terminal (in a script or a pipe), there are no keys: one plain line is printed every 10 chapters and on every state change, a pause ends the command, and SIGINT once pauses and twice stops.

## Budget

The budget caps the novel's total recorded spend across every command and run, not just the current run. Set it with `--budget <usd>` on `translate` or `eval`. It is saved in `tsuzuki.json`, so later runs keep it. Before starting a chapter, Tsuzuki reserves 1.5 times its expected cost for it and for every chapter in flight. If that would cross the budget, it stops starting chapters and pauses with "budget reached". Raise the budget (`b`, or `--budget` on the next run) to continue.

The meter counts only what the providers report back with each response. Provider spend limits are the backstop, and they are not exact to the cent.

## Editing the glossary

In the web UI, the Glossary page has "Add a term…" and an Edit button on each entry. A term saved there is always marked `"origin": "manual"`, so a rebuild keeps it. Only terms you added or changed there can be deleted. Editing does not cost anything and does not mark what was learned as out of date. The page refuses an edit while a run is going in that novel.

`learned/glossary.json` can also be edited by hand. Each entry is keyed by its source-language form:

```json
{
  "source": "王明",
  "rendering": "Wang Ming",
  "type": "character",
  "gender": "male",
  "aliases": ["小明"],
  "status": "locked",
  "origin": "manual",
  "acceptedRenderings": ["Ming"],
  "reading": null,
  "allowShort": false,
  "chapterCount": 42,
  "firstSeen": 1,
  "note": null
}
```

- Change `rendering` to fix a name everywhere from the next chapter on.
- Set `status` to `locked` and QC flags any chapter that does not use the rendering. `provisional` entries only produce a warning.
- Set `origin` to `manual` so that `learn` and `prepass` never overwrite the entry.
- Add other spellings QC should accept to `acceptedRenderings`, and other source forms to `aliases`.
- `allowShort` lets a one-character name (or a one-syllable Korean name) match.

`learned/style-guide.md` is plain markdown and can be edited too. Edits apply to chapters translated afterwards. Chapters already saved keep their text, except that `translate --retry-flagged` retranslates the flagged ones.

## Tests

```sh
bun test           # unit and end-to-end tests on a fake engine; no keys, no network
bun run check      # lint, the web UI build, both typechecks and the tests
```

The web UI's browser tests drive a headless Chrome against the built UI, also on fake engines. They need the browser once (about 100 MB):

```sh
bunx playwright-core install chromium-headless-shell   # once
bun run check:e2e  # builds the UI, then runs ui/e2e/*.e2e.ts
```

Run `check:e2e` while nothing else is building `ui/dist`: a build in the middle of the run removes files the test server is serving.

The opt-in smoke test makes one tiny real call per provider, costs a fraction of a cent, and skips each provider whose credentials are missing:

```sh
TSUZUKI_SMOKE=1 bun test tests/smoke
```
