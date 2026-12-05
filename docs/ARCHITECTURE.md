# Tsuzuki v1 architecture

`docs/BRIEF.md` holds the requirements and the verified research. This document is the design that follows from it. Where the two disagree, the brief wins and this file is wrong.

## 1. Shape of the system

Tsuzuki is a CLI, with a local web UI on top of the same code. Each novel lives in its own folder (a workspace). Every command reads and writes that folder and nothing else.

```
EPUB or folder ──import──▶ chapters (raw, human)
                              │
                           align ──▶ alignment groups (raw 112 = human 118–119)
                              │
                           learn ──▶ learned/: glossary, style guide, examples, voices   (holdout excluded)
                              │
                          prepass ─▶ per-chapter notes: summary, terms, content flags; glossary gets provisional terms
                              │
              ┌───────────────┴───────────────┐
            eval (holdout chapters)        translate (chapters after the human translation)
              │                               │
        eval/report-N.md               out/chapters/NNNN.md ──export──▶ out/<title>.epub
```

Every model call goes through one `Engine` interface. Every paid command (learn, prepass, translate, eval, and `align --verify`) runs through one run controller, which is what gives all of them pause, stop, resume, a budget and a status line. Every physical provider attempt, retries and fallbacks included, first passes the controller's `dispatch` hook, so the budget and a pause hold it before anything is sent.

### Modules

| Folder | Owns | Depends on |
|---|---|---|
| `src/core/` | Contracts: domain types, price table, `Store`/`Workspace` interfaces, run types, atomic file write | nothing |
| `src/engines/` | `Engine` contract, fake engine, Claude and OpenAI adapters, engine factory, clearance gate, retries and the minors-refusal block (`gate.ts`) | core |
| `src/store/` | SQLite store, workspace folder, config load/save | core |
| `src/ingest/` | EPUB/folder import, HTML to text, markdown and EPUB output | core |
| `src/text/` | Pure text functions: glossary matching, QC, chapter alignment, chrF | core |
| `src/knowledge/` | align (with optional model check), learn, prepass, and the clearance helpers (`clearance.ts`, section 10) | core, store, text, engines |
| `src/translate/` | Prompt builder, chapter worker, refusal handling, eval | core, store, text, ingest, engines, knowledge (the clearance helpers) |
| `src/run/` | Run controller, its budget guard and the `dispatch` hook every provider attempt passes | core |
| `src/app/` | What a command does without a terminal, shared by the CLI and the web UI: `driveStep` (one step through the run controller, with the clearance gate wired to the controller's `dispatch` hook, and the clearance check around `finish`), `prepareRun` (learn, prepass, translate, eval, align with `--verify`), `planTranslate`, `planAlign` and `planLearn` (each reads the learned files first, through `withLearnedRead`, then the rest in one store snapshot), `createNovel`, `importSides`, `alignNovel`, `exportBook`, `exportNovel` and `withdrawUnreleased`, `statusReport`, and the engine helpers (`workspaceEngines`, `requireEngine`, `engineReport`) | core, store, engines, ingest, knowledge, translate, run |
| `src/cli/` | Argument parsing, commands, status line, key controls | everything |
| `ui/` | The local web UI (`tsuzuki ui`, `docs/ui/DESIGN.md`): pages, the run manager, the event stream and the request guard. It reaches the pipeline only through `src/app` and the novel lock | app, core, store, engines |

Contract files are written by the architect and no builder edits them: `src/core/types.ts`, `src/core/pricing.ts`, `src/core/store.ts`, `src/core/run.ts`, `src/core/fs.ts`, `src/engines/engine.ts`, `src/engines/fake.ts`. If a builder needs a contract changed, they say so instead of working around it.

## 2. CLI

Run as `bun run tsuzuki <command>` or `tsuzuki <command>`. Arguments are parsed with `node:util` `parseArgs`. Every command takes `-C, --dir <novel folder>` (default: current directory).

| Command | What it does | Flags |
|---|---|---|
| `init <dir>` | Creates the workspace and writes `tsuzuki.json` with all defaults spelled out | `--title`, `--author`, `--lang zh\|ko\|ja` (required), `--provider claude\|openai` (model blocks; default `claude`) |
| `import` | Loads chapters from an EPUB or a folder. Replaces that side | `--raw <path>`, `--human <path>` (one or both), `--min-chars 200` |
| `align` | Pairs raw and human chapters. Prints low-confidence groups | `--verify` (model check of weak groups and the last group), `--set raw:112=human:118-119` (manual, repeatable), `--reset` (drop manual and verified groups), `--show` |
| `learn` | Builds glossary, style guide, examples and voices from aligned pairs outside the holdout | `--holdout <n>` (saved to `tsuzuki.json`) |
| `prepass` | Summary, terms and content flags for raw chapters | `--from`, `--to` (default: holdout start minus `context.summaries`, through the end) |
| `translate` | Translates raw chapters after the human translation | `--from`, `--to`, `--limit <n>`, `--engine`, `--model`, `--effort`, `--budget <usd>`, `--concurrency <n>`, `--retry-flagged`, `--retry-refused`, `--dry-run` |
| `eval` | Translates the holdout without showing the human version, then scores it | `--engine`, `--model`, `--effort`, `--judge`, `--budget`, `--concurrency` |
| `export` | Rewrites `out/chapters/*.md` and rebuilds the EPUB from the database | `--with-human` / `--no-with-human` (prepend the human chapters or not; saved to `tsuzuki.json`), `--epub <path>` |
| `status` | Chapter counts by state, spend by purpose and model, flagged chapters, which engines are usable | `--json` |
| `ui` | Builds the web UI, serves it on `127.0.0.1` and opens the browser: the steps above as pages, for every novel in a library folder (`docs/ui/DESIGN.md`). With `-C`, or run inside a novel folder, it opens that novel | `--novels <dir>` (the library folder; default: the folder holding `-C`, else the current folder, or the one above it when the current folder is a novel), `--port <n>` (default 4777), `--no-open` |

`--engine`, `--model`, `--effort`, `--concurrency` override the config for one run. `--budget` is written back to `tsuzuki.json`, because the budget is a property of the novel (section 8). So is `learn --holdout`, once learn has recorded the split, so a bare `tsuzuki learn` (which a clearance pause asks for) keeps the same split instead of going back to the default and raising the generation. `export --with-human` and `--no-with-human` save the choice as `export.withHuman` once the build's checks pass (a refused export keeps the old one), so a bare `export` and translate's own EPUB rebuilds keep it; a file without the block reads as `false`. `export` always takes the novel's lock, so it fails while another command runs and can never publish an EPUB that a command withdrew meanwhile. `init --provider claude` writes the defaults (section 6, "Effort and thinking defaults"); `init --provider openai` writes `gpt-6.2-sol` for `translate`, `gpt-6-luna` for `cheap` and the Claude translate default as fallback, mirroring the Claude defaults; a fallback whose provider is not set up is skipped. When a command needs an engine that is unavailable, the error names that engine's credentials and the `translate` or `cheap` block that asked for it. Translate and eval need exactly the engines their plan's routes name: a run the plan sends to the fallback alone needs no primary, and when a chapter or judge call has no usable engine at all, the plan, the dry run and the start say "No engine can be used: …" with each engine's reason and setup (U68, U69). `translate --dry-run` prints the job count, the estimated cost (and, with `--retry-refused`, which refused chapters are sent again) and the full prompt for the first chapter, and makes no calls; it validates `--budget` but does not save it.

learn, prepass, translate and eval all show the status line and accept the key controls. Resuming is running the same command again: finished chapters are skipped.

`tsuzuki ui` reaches the same steps through `src/app/` (`prepareRun`, `driveStep`, the novel operations and `exportNovel`), so the clearance gate, the budget guard, the fake-folder guard and the minors blocks are the ones the commands use. A UI run holds the novel's `tsuzuki.lock` as `<command> from the web UI`, also while it is paused, so commands and the UI take turns per novel.

`translate` rebuilds the EPUB every 25 saved chapters and whenever the run pauses, stops or finishes, with the human chapters first when `export.withHuman` is set.

## 3. Workspace on disk

```
<novel>/
  tsuzuki.json            config (NovelConfig). Hand-editable.
  tsuzuki.db              SQLite, WAL mode, 5 s busy timeout. Chapters, alignment, notes, translations, ledger, runs.
  tsuzuki.lock            { pid, command, startedAt } while import, align, learn, prepass, eval, export or
                          translate (not --dry-run) runs. A second one refuses. A dead pid's lock is
                          reclaimed by renaming it to a unique name and checking the moved file is the
                          one read, so of two reclaimers only one takes the novel.
                          status and translate --dry-run take no lock, and they never upgrade an older
                          database: they refuse it and ask for a command that takes the lock.
  learned/
    glossary.json         Glossary. Hand-editable: change a rendering, lock an entry. An entry the
                          owner adds gets origin `manual`, which a rebuild of a stale bundle keeps.
    style-guide.md        One page of markdown. Hand-editable.
    examples.json         ExamplePassage[]
    voices.json           VoiceSheet[]
    stats.json            { lengthRatio }
                          The bundle's stamp is `meta.learned_generation` in the database (section 10).
  out/
    chapters/0412.md      One file per translated chapter, written the moment it is saved.
    <title>.epub          Rebuilt from the database. Its manifest is `meta.epub_build:<path>` (see export).
  eval/
    report-<runId>.json   The published report: its generation, markdown, cost numbers and each chapter's eval
                          translation. Once not current, rewritten down to its numbers.
    report-<runId>.md     A copy of the markdown, for reading in an editor.
    <runId>/0301.md       Human and machine versions side by side.
```

Two rules decide where data lives. State that a program queries and that must survive a crash goes in SQLite. Things the owner should be able to read and edit go in files under `learned/`. Nothing lives in both. `out/` is derived and can always be regenerated with `export`.

Tsuzuki deletes only files it can prove it wrote: this exact file, never recursively, never through a link. Every writer of a file under `out/` or `eval/`, and the web UI's upload into `imports/<side>/`, records in `managed_files` the staging name it writes first and, once the rename has succeeded, the published path, relative to the novel folder, with the sha256 of the bytes it published (`src/store/managed.ts`). Cleanup deletes a recorded path only while the file there still matches (`isManaged`): no folder between the novel and the file is a link (the real path of its folder is its logical path), the path itself is a regular file by `lstat`, and its bytes hash to the record. A staging file matches by its random name alone. Otherwise the record is dropped and the file left. A writer refuses, before it creates anything, to write through a folder inside the novel that is a link, naming the folder (U74), so a published file is always where its record leads. So a file the owner put anywhere in the novel folder, or in place of one of Tsuzuki's, is left alone, and so is every file recorded before schema 7. Every write and delete of one novel's managed files runs inside `withManagedFiles`, one in-process mutex per novel (other processes are shut out by the novel's lock): a chapter writer reads its row inside it, so it publishes only what is released when it writes, and withdrawal holds it for its whole walk, so it never forgets a path that a writer is still publishing. An upload is the owner's source: withdrawal keeps it, and only the next upload of that side deletes it, after writing its own files. An upload is refused, with the names, when a file Tsuzuki did not save there, or one it saved that the owner has replaced since, has the name of an uploaded file, or is a chapter file the importer would read with the upload.

No write publishes over a file of the owner's either (`ownerFileAt`): something at the path that is not a recorded file Tsuzuki still matches, and whose bytes are not the ones about to be published. `writeStaged` checks it inside its turn, just before the rename, and refuses with a sentence that names the file, tells the owner to move it and, for an EPUB, to choose another path with `tsuzuki export --epub <path>`. `exportBook` checks every chapter file and the EPUB it would write before it writes anything, so a refused build changes nothing; the translate worker's chapter write refuses the same way (its row is saved, and the file is left as it is). The same bytes lose nothing when written over, and the write records them, which is how a file an older Tsuzuki wrote is taken back. A path outside the novel (an `--epub` the owner named) is the owner's choice and is written over as before. A crash between a rename and its record leaves the published file unrecorded (or under the earlier hash): it is never withdrawn, and the next write of that path refuses until the owner moves it. Losing track of a file is the safe failure.

The glossary is a file because it is small (a few thousand entries, loaded once per run and matched in memory) and because the owner correcting a name is the most likely manual edit.

### SQLite schema

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- schema_version (6); clearance_generation, clearance_reason and clearance_raised_run (written only by the store);
  -- learned_generation (the learned/ bundle's stamp, "<generation> <nonce>"); holdout_raw_from;
  -- epub_build:<path> (an EPUB's manifest); reply caches keyed by prompt hash

CREATE TABLE chapters (
  side TEXT NOT NULL CHECK (side IN ('raw','human')),
  idx INTEGER NOT NULL,                 -- 1-based reading order on that side
  title TEXT NOT NULL, text TEXT NOT NULL, char_count INTEGER NOT NULL,
  source_ref TEXT NOT NULL, sha256 TEXT NOT NULL,
  PRIMARY KEY (side, idx));

CREATE TABLE alignment (
  pos INTEGER PRIMARY KEY,              -- reading order
  raw_from INTEGER, raw_to INTEGER, human_from INTEGER, human_to INTEGER,   -- a NULL pair = no counterpart
  confidence REAL NOT NULL, method TEXT NOT NULL);                          -- auto | verified | manual

CREATE TABLE chapter_notes (
  raw_idx INTEGER PRIMARY KEY, summary TEXT NOT NULL,
  terms_json TEXT NOT NULL, flags_json TEXT NOT NULL,
  model TEXT NOT NULL, created_at TEXT NOT NULL,
  generation INTEGER,                   -- clearance generation the summary and terms were built at; NULL before schema 3
  prompt_hash TEXT);                    -- sha256 of the model choice and prompt that produced them

CREATE TABLE blocked_texts (            -- raw texts whose notes were ever flagged or refused (section 10)
  sha256 TEXT PRIMARY KEY, flags_json TEXT NOT NULL, model TEXT NOT NULL);

CREATE TABLE refused_prompts (          -- prompts (sha256 of prefix and body) refused for naming minors; never sent again
  prompt_hash TEXT PRIMARY KEY, model TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, command TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, outcome TEXT);

CREATE TABLE translations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_idx INTEGER NOT NULL, purpose TEXT NOT NULL,          -- translate | eval
  is_current INTEGER NOT NULL, run_id INTEGER NOT NULL REFERENCES runs(id),
  status TEXT NOT NULL,                                     -- done | flagged | refused | blocked
  engine TEXT NOT NULL, model TEXT NOT NULL,
  requested_json TEXT NOT NULL,                             -- ModelChoice requested before any fallback
  attempts INTEGER NOT NULL,
  text TEXT,                                                -- NULL for refused and blocked
  detail_json TEXT NOT NULL,                                -- the status-specific fields of Translation
  usage_json TEXT NOT NULL, cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  generation INTEGER,                                       -- clearance generation of its prompt; NULL before schema 3
  prompt_hash TEXT);                                        -- sha256 of the prefix and body that produced `text`; NULL before schema 5
CREATE UNIQUE INDEX translations_current ON translations (raw_idx, purpose) WHERE is_current = 1;

CREATE TABLE ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, at TEXT NOT NULL,
  purpose TEXT NOT NULL, raw_idx INTEGER, engine TEXT NOT NULL, model TEXT NOT NULL,
  input_uncached INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write_short INTEGER NOT NULL, cache_write_long INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
  cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL, outcome TEXT NOT NULL);

-- Files Tsuzuki wrote (section 3); cleanup deletes nothing else.
CREATE TABLE managed_files (
  path TEXT PRIMARY KEY,        -- relative to the novel folder
  kind TEXT NOT NULL,           -- upload, chapter, epub, eval-record, eval-report, eval-side, staging
  run_id INTEGER,               -- the eval run an eval file belongs to
  raw_idx INTEGER,              -- a chapter file's raw chapter; a side file's group's first raw chapter
  sha256 TEXT);                 -- the bytes published there, recorded after the rename; NULL for staging
```

Opening a schema 1 or 2 database, in one transaction, adds the stamp columns (NULL on existing rows), drops `chapter_notes.basis_json`, deletes the `learn:terms:*` and `learned_generation` meta rows, sets `clearance_generation` to 1 with the reason "this novel folder was last used by an older Tsuzuki", and records the schema version. Every existing artifact is then stale and flags are kept, so the owner runs `learn` and `prepass` once. Old `basis` fields in `learned/*.json` and `detail_json` are ignored on read; `learned/style-basis.json` is ignored and left where it is, since no record proves Tsuzuki wrote it.

Schema 4 adds `refused_prompts`. In the same upgrade transaction the hash of every raw chapter whose notes are not clean goes into `blocked_texts`, and every other raw chapter with that text gets the same flags (notes are created where there were none). A schema 3 database keeps its generation and raises it only when one of those copies had clean notes. Opening a schema 1 or 2 database runs both steps and starts at generation 1, as above.

Schema 5 adds `translations.prompt_hash` and raises nothing. Rows saved before it keep their generation and have no hash, so they cannot be restamped after the next raise ([ADR 0002](adr/0002-release-and-publish.md)).

Schema 6 adds `managed_files` and records nothing in it, so files written before it are never deleted; the next write of each path records it.

Schema 7 adds `managed_files.sha256`, NULL on every existing row. Such a record proves nothing about the file now at its path (the owner may have replaced it), so cleanup drops it and leaves the file; the next write of the path records it with its hash.

Only an open that holds the novel's lock creates or upgrades the database, or turns on WAL. An open without it (`status`, `translate --dry-run`, every read of the web UI) writes nothing, its journal mode included: it sets `PRAGMA query_only`, so SQLite refuses any write through it, and on a missing or older database throws "This novel was last used by an older Tsuzuki. Run "tsuzuki export" in its folder once to upgrade it; that spends nothing." Every command that takes the lock upgrades; export is named because it needs no arguments and makes no call. The CLI prints the sentence and exits 1; the web UI answers every page of that novel with it, as a 404, and shows it on the library card.

`saveTranslation` inserts the translation, clears the previous `is_current` row and appends the ledger rows in one transaction. That is the "save each chapter atomically" rule. Old translations are kept so a retranslation can be compared with what it replaced.

Reimporting a side compares chapter sha256: a changed or removed chapter clears the alignment, and for raw chapters their notes and current translations, and raises the clearance generation (section 10); the ledger and older translation rows are kept; new chapters invalidate nothing.

There is no "running" or "failed" state in the database. A chapter is finished when it has a current row; otherwise it is pending. A crash therefore needs no recovery step.

## 4. Stages

### import

- **EPUB:** spine order is chapter order. EPUB 2 files are upgraded into a temp copy first (section 12). The nav document and spine items with fewer than `--min-chars` characters of text are skipped and listed.
- **Folder:** `.txt`, `.md`, `.html`, `.htm` files, sorted by the first number in the file name, then by name.
- **Text:** HTML goes through `linkedom`. Block elements become paragraphs separated by one blank line. `<ruby>強敵<rt>とも</rt></ruby>` becomes `強敵[とも]`; `<rp>` is dropped. Images and other media are dropped (deferred). The title is the first heading, else `<title>`, else the file name.
- Importing a side replaces it. Importing never writes to the owner's files.

### align

Deterministic and free by default. A dynamic program walks both chapter lists in order and chooses between 1:1, 1:2, 2:1, 1:3, 3:1 and skip-one-side steps. The cost of a step is how far the group's length ratio (English chars per source char) is from the book's median ratio, plus a penalty for anything that is not 1:1. Chapter numbers parsed from titles, when both sides have them, reduce the cost of steps whose numbers agree. Confidence is derived from the step cost and its margin over the next-best step.

`--verify` is a run step (`prepareRun` with `command: "align"`): it goes through the run controller with one job per group, so it shows the status line and can be paused, stopped, resumed and budgeted like the other paid commands. It asks the cheap model whether weak groups (confidence below 0.6, capped at 30) and the last aligned group describe the same events, given the first and last 600 characters of each side. The last group matters most, because it decides which raw chapter translation starts at. Only sendable groups are sent (section 10): a group whose stored notes already block it is left out before the 30 weakest are chosen; right before each call, the group's raw chapters without notes get the content check (the prepass notes call, booked as `prepass`), and a group that is not sendable then is skipped. A skipped group keeps its alignment unchecked, and the command prints how many groups it skipped. A verify request's subjects (section 6) are the group's whole raw range, because its human excerpt is cleared by that range; a refusal naming minors flags them (section 10) and the gate pauses the run for `clearance-changed`; a budget the next check does not fit pauses it for `budget`, and resume goes on with the groups not checked yet. A yes marks the group `verified` (job `done`); a no, or a reply that is not a clean answer, leaves it weak (job `flagged`). `--set` overrides a group by hand and marks it `manual`.

The alignment, with the `--set` values, is saved before `--verify` builds anything to send, and the files of what a changed pairing sets aside are withdrawn right then (U65), so they are gone even while the check waits on the budget. Every precondition, the fake-folder guard and an invalid `--set` included, is checked by `prepareRun` before the pairing is saved, so a refused `align --verify` changes nothing (U75). The web UI's "Check weak pairs" plans first (`planAlign`: the cheap model, the budget, the pairs it checks and their estimate, the pairing it would save and the clearance generation, hashed into a revision) and starts with that revision as `confirmed`; the start plans again under the lock and refuses with `PlanChanged` when anything moved. The CLI's `align --verify` passes no `confirmed`, as CLI translate does. A changed range raises the clearance generation first, so the checks and verify calls carry the new one, and the content check goes without the glossary learned through the old pairing (that bundle is stale now). The verified marks are saved afterwards; the ranges are the same, so that save raises nothing.

Every `align` run keeps what the owner and `--verify` decided: saved `manual` groups and the new `--set` values are resolved first (a later one drops every earlier one it overlaps on either side, so the new values win), and the winners are then applied once to the fresh automatic pairing, so chapters a narrowed manual group no longer covers go back to the automatic pairing; and a recomputed group with the same ranges as a saved `verified` group stays `verified`, so `--verify` does not pay for it again. `--reset` drops both and starts from the automatic pairing. A reimport clears the alignment, so these never outlive a changed book.

### learn

Uses aligned groups that lie wholly before the holdout. The holdout is the last `holdout` groups that have both sides. `learn` first records its first raw index with `setHoldout` (a change from a saved value raises the clearance generation), then reads the generation, which stamps every request it makes and the bundle it saves (section 10). Learn runs before the prepass, so it checks its own chapters: a training group is a job when any of its raw chapters has no notes or its terms prompt has no cached reply. A group a stored note already blocks is a job only while it has unchecked chapters, and its estimate covers those checks alone, so a rerun reserves no budget for a terms call it will not make. The job first runs the content check on every unchecked raw chapter of the group (booked as `prepass`), even after one comes back flagged or refused, so no chapter is left unchecked, then marks the group `blocked` if it is not sendable (section 10), and only then makes the terms call. `finish` reads the sendable training groups once and builds the whole bundle from that list; the command prints how many groups it left out. It takes terms from cached replies only, so a group whose terms job failed adds none and is asked again by the next learn, and `finish` itself never resends it. Learn fails when no training group is sendable.

Every learn call (terms, style, voices) goes through `cachedCall`: its reply is saved in `meta` under `learn:reply:<sha256>` of the model choice (engine, model, effort, thinking) and the full prompt, and reused whenever a prompt built now hashes the same. The prompt holds the group's text, so a reimport or a narrowed group asks again. A resumed learn, or a rebuild after a flag, replays the replies it already has. A learn call refused with a reason that names minors, as a refusal or as plain text in place of the JSON reply, is handled by the clearance gate (section 10): it flags every raw chapter of the request's subjects in one transaction and never sends that prompt again. The subjects are the terms group, every sampled style group, and for voices the groups whose human text supplied a line plus the groups whose terms named a listed character (by source form, alias or rendering). A manual entry no group observed is the owner's text and flags nothing. A refused terms job ends `blocked`; a refused style or voices call ends the run `paused` for `clearance-changed`, and the next learn samples from what is left.

1. **Terms** (cheap model, one call per aligned group, through the run controller): given the raw and human text, return `Term[]` as structured output.
2. **Glossary** (no model): merge the terms of the sendable groups by normalized source form into the base glossary. The base is the current bundle's glossary, so hand-locked entries survive. When the bundle is stale, the base is its `manual` entries alone, and the command prints `The glossary was rebuilt because <reason>. Entries with "origin": "manual" were kept; other hand edits were not.` With no bundle yet the base is empty. The most frequent rendering wins. An entry is `locked` when it was seen in at least 2 chapters and its winning rendering has at least 80% of the votes; otherwise `provisional` with the alternatives in `note`. Existing `manual` entries are never overwritten.
3. **Style guide and examples** (translate model, one call): 6 aligned 1:1 chapters spread over the sendable training groups go in; a one-page style guide and 2–3 example passages come out. Each example must be a verbatim substring of its chapter, checked in code; a failed check falls back to the opening paragraphs of a 1:1 pair.
4. **Voices** (translate model, one call): the 12 most frequent `character` entries with origin `human` or `manual`, with sampled lines of dialogue around their names, produce one `VoiceSheet` each. Prepass entries are left out so the prompt, and its cached reply, change only with what learn or the owner wrote.
5. **Stats** (no model): median English-to-source character ratio over the 1:1 pairs among the sendable training groups, written to `stats.json`.

`saveLearned(bundle, generation)` deletes the stamp, writes the files, then sets `meta.learned_generation`, so a failure in between leaves the whole bundle stale.

### prepass

Cheap model, one call per raw chapter, structured output: a summary of at most 120 words written from the raw text, the chapter's terms with suggested renderings, and `ContentFlags`. The prepass needs a current bundle: it reads the clearance generation first and fails with the stale-bundle sentence (section 8) otherwise. The human and manual entries of that bundle are sent as the cached prefix, built once per run, so the model reuses the human renderings. Prepass entries are left out, so the prompt, and its hash, change only with what learn or the owner wrote. Each notes row records the generation and `prompt_hash` of its request. Its summary and terms are used only while the generation is current; its flags alone decide whether the chapter is clean.

Before listing jobs, a clean chapter whose notes are stale is restamped without a call when a prompt it could be asked with now has its `prompt_hash`: the run's prompt, or the one with an empty glossary that learn and `align --verify` send when no bundle is current. Both are built from data sendable now, so the reply may be reused. Otherwise it is asked again, as is a chapter without notes; flagged or refused notes are never asked again. So after a flag the rebuild costs nothing unless the human glossary changed.

When the run finishes, it loads the bundle again (still current at the run's generation) and the terms of current notes at or after `meta.holdout_raw_from` are merged into `glossary.json` as `provisional` entries with origin `prepass` (same merge rule as learn; locked and manual entries are untouched). Existing provisional prepass entries are rebuilt from those same notes alone (their saved aliases and rendering are not reused), so one that no clean chapter names any more (its chapter was flagged since, for instance by a provider's minors refusal) is dropped, and its rendering, aliases, `chapterCount` and `firstSeen` come only from clean chapters. Notes of training chapters, which learn's checks also write, are left out, so the cheap model's renderings never compete with the human ones, and a flagged chapter's source terms never reach a prompt. After this the glossary is fixed, which is what lets chapters be translated in any order and in parallel.

The notes call is the content check, and learn and `align --verify` use the same one. A refused check is saved as notes with no summary and no terms, so it is billed once and never asked again. When the refusal names minors, as a refusal or as plain text in place of the JSON reply, the gate has already flagged the chapter `minorsInSexualContent` (section 10); any other refusal sets `checkRefused`. A chapter that is no longer clean once the call returns has its reply dropped: the job is `refused` when the gate flagged it, `blocked` when a copy of its text was flagged meanwhile. Either way it is marked, not failed, so it is not retried.

A chapter whose flags say `minorsInSexualContent` or `checkRefused` is recorded as `blocked` by translate (reason `minors-in-sexual-content` or `content-check-refused`) and is never sent to any engine (section 10).

### translate

For each pending raw chapter: build the prompt, call the engine, run QC, save, write the markdown file. Details are in sections 5, 9 and 10.

Pending means: in range, with no current `translate` row, or with a stale one: a `done` or `flagged` row whose generation is not the counter. Before listing jobs the step builds each stale row's prompt as it would send it now, and a row whose `prompt_hash` matches is restamped to the current generation without a call (`restampTranslation`, ADR 0002; it writes only while the counter is still the generation the prompt was built at); the dry run counts these instead. So after a flag only the chapters whose prompt changed are translated again. A job's route is the translate choice (after `--engine`), then the fallback if it runs on another engine, each only while its engine is usable now, so the plan, its revision and the dry run name what is called. A `refused` row records the engines that refused it (`refusedBy`) and the engines on its run's route that were never asked (`unasked`): the worker saves the row after each refusal, before the next engine asks, so a stop or a failure while the fallback waits keeps the refusal and its charge. A plain run treats a refused row with `unasked` engines as pending and sends it only to those of them that are usable: it finishes what the owner confirmed. With `--retry-refused`, a refused row is pending when any usable engine on the route is not in its `refusedBy`. Either way the chapter goes to the first engine left and, after a refusal, the next; a new `refused` row keeps the earlier `refusedBy`, so no engine is asked twice. A `blocked` row is never pending under any flag, and the gate and the minors rules apply as on any other call. With `--retry-flagged`, chapters whose current row is `flagged` are also pending, and their previous QC findings are appended to the body as "the last attempt had these problems". The findings quote that attempt's output (untranslated runs, renderings), which may echo anything its prompt carried, so they are sent only when the row's generation is the run's (section 10); otherwise the retry goes without the note. A glossary-missing finding is also repeated only when the new prompt matches that entry with the same rendering, so the note never contradicts the glossary sent with it. The default range starts at the first raw chapter after the last aligned group with a human side. Translate needs a current bundle and fails before any call otherwise. It reads the clearance generation once, builds the prefix once, and stamps every request and saved row with it. A pending chapter without current prepass notes (none, or clean notes built at another generation) is not dispatched; the command lists it as having no current prepass notes and asks for `tsuzuki prepass`. When human chapters are imported but the alignment is empty (a reimport clears it), translate and eval refuse to run and ask for `tsuzuki align`, since every human-covered chapter would otherwise look pending.

### export

Reads translation text only through `releasedTranslation` and chapters through `releasedChapter` (ADR 0002). Released `done` and `flagged` chapters are included as they are; a stale row counts as not translated yet. Notes that are not clean win over any row: a chapter blocked after it was translated is a placeholder, never its old text. `refused` and `blocked` chapters get a one-line placeholder so a gap is never silent; a placeholder's title is only "Chapter N", since a blocked chapter's raw title is its text too, and a `blocked` placeholder says whether the content check was refused, the chapter was blocked, or it was declined by the provider. A raw chapter without a current row that sits between two exported chapters gets a "not translated yet" placeholder (a blocked one between them gets the blocked placeholder); with `--with-human`, gaps are filled from the first chapter after the human translation, and a human chapter is included only when it is released: inside an aligned pair whose raw chapters all have clean notes. Any other human chapter is a placeholder. A chapter file Tsuzuki wrote without a released `done` or `flagged` translation, or under an older name (the padding grows with the chapter count), is deleted (the translate worker writes or removes each chapter's file after a save by the same rule, through `writeChapterOutput` in `src/translate/output.ts`, so translate needs nothing from `src/app`; the export writes its chapter files through it too). When no translations remain, the manifests of the target and the default EPUB are cleared, so withdrawal deletes them. The EPUB is built fresh in a recorded staging file, renamed over the old one and recorded with its hash (`writeStaged`). The book's contents are read inside the turn that publishes it (`withManagedFiles`), so a withdrawal that ran after the build began is never undone (U64).

Withdrawal (U38): `withdrawUnreleased(workspace)` in `src/app/export.ts` is the one function that removes files the owner can open directly once their text is no longer released. It walks `managed_files`, never a folder, and deletes through `removeManaged` (section 3): chapter files by the rule above, every recorded EPUB (an old title's or an `--epub` path inside the novel included) whose `epubState` is not `valid`, an eval run's `report-<runId>.md` and side files when its published record is not current (a side file also when its group is not released now), and any staging file a crash left. Such a record is rewritten, in one atomic write, down to its numbers (`withdrawEvalRecord`: the cost facts and each chapter's status, model and cost, with no markdown, chapter text or findings), which the page still shows. When that rewrite fails the record is deleted instead, and when the delete fails too the error is kept. A failure never stops the rest of the withdrawal; it throws once at the end, and `driveStep` reports it as a warning. It runs under the novel's lock at the end of every run (`driveStep`, whether the run finished, paused, stopped or failed), at the end of `importSides` and `alignNovel` (so the CLI and the web UI withdraw alike), and inside every build. Every EPUB builder holds the lock too (`export`, the web Build, translate's rebuilds), and in one process withdrawal, builds and chapter writers take turns (`withManagedFiles`), so a late build cannot bring back a file that was withdrawn.

Each build records a manifest (ADR 0002) in `meta.epub_build:<absolute path>`: the sha256 of the file, the `withHuman` choice, what the book holds by kind (human, translated, flagged, and refused, blocked and pending placeholders), and every item of text in it (a machine chapter by its translation row's id, a human chapter by the sha256 of its title and text, both of which the file embeds). The manifest is written first and the file renamed into place second. `epubState` reads the file's bytes once: the file is valid when they hash to the manifest's value and every item is still released, and up to date when the items equal what a build would hold now. The manifest, the item checks and the build-now comparison are one read transaction (`store.snapshot`), so the answer holds for one state of the database. So a file from another build than its manifest, a file holding a chapter blocked since (with or without a generation raise), and a file holding stale translations are all invalid, and a file whose rows were all restamped is valid again. The web UI's download route serves only a valid file.

## 5. Prompt layout

The prefix is byte-identical for every chapter in a run. Anything that varies goes in the body.

```
PREFIX (cached)
  Instructions: translate from <lang> into English; output only the chapter as markdown,
    "# <title>" first, one paragraph per source paragraph, blank line between paragraphs;
    use glossary renderings exactly; `base[reading]` is ruby, translate the base;
    no notes, no summaries, nothing omitted.
  Style guide
  Example passages (source, then the human translation)
  Character voices
  Core glossary: the `coreGlossarySize` entries with the highest chapterCount,
    sorted by source, one per line: source → rendering (type, gender)
--- cache breakpoint ---
BODY
  Glossary for this chapter: matched entries that are not in the core glossary
  Story so far: prepass summaries of the previous `summaries` chapters
  End of the previous chapter: last `tailChars` characters of the previous raw chapter
  Chapter to translate: title, blank line, text
```

Translation output is plain markdown, not JSON. A truncated plain-text chapter is still readable and checkable; a truncated JSON document is neither. Structured output (`json` on the request) is used for align, learn, prepass and the eval judge.

Prefix order is deterministic (glossary sorted by source form, no timestamps). `prefixHash` is stored with every translation.

## 6. Engine interface

Defined in `src/engines/engine.ts`.

```ts
interface Engine {
  readonly id: EngineId;
  complete(request: EngineRequest, signal: AbortSignal): Promise<EngineResult>;
}
```

One method. A request carries the model, effort, thinking mode, `prefix`, `body`, an optional JSON schema, the output cap, the cache lifetime, `generation`, the clearance generation read before anything in it was built, and `subjects`, the raw chapter ranges whose text or paired human text the prompt carries (section 10). Both are required, so no request can be built without saying what it is cleared by and what a refusal naming minors blocks. `complete` resolves with an `EngineResult` (`ok`, `refusal` or `truncated`, each with usage and dollars) or rejects with an `EngineError`. A refusal is a result because it is billed and the pipeline has to react to it; an error means no answer came back.

The engine factory returns `ready` or `unavailable` with a reason, with the bare adapters. No command assumes a provider exists: `status` shows which engines are usable, and a missing fallback only means refusals are not retried.

Every provider a sending step gets is wrapped by `clearanceGate` (`src/engines/gate.ts`), through one helper, `workspaceEngines` in `src/app/engines.ts`, so injected fake engines get it too. The gate is the only place that retries: `rate-limited`, `overloaded` and `transient` up to 4 times for every purpose, waiting the provider's `retryAfterMs` when it is at most 60 s, else an exponential backoff. Before each attempt it compares the store's clearance generation with the request's, looks the request's `refusalKey` (sha256 of prefix and body alone, whatever the model choice) up in `refused_prompts`, and checks that no chapter of its `subjects` has notes that are not clean; any of these rejects with `clearance-changed` without calling the adapter, naming why. After the adapter answers, `refusesForMinors` matches a `refusal` whose detail or category names minors, and an `ok` reply to a JSON request that names minors and is not an object with the schema's required keys (a refusal written as plain text, or as JSON of another shape); a `truncated` reply never matches, since a JSON reply cut off at the token limit is never valid and may well mention a child. On a match the gate calls `recordMinorsRefusal`, which runs `store.blockForMinors(request.subjects, key, model)`, and returns the result unchanged, so callers keep their own refusal handling. When that write fails, `recordMinorsRefusal` throws `clearance-changed` instead, so the run pauses rather than retrying the job. `clearance-changed` pauses the run like `credit-exhausted` (section 8).

### Common usage shape

```ts
type Usage = { inputUncached; cacheRead; cacheWriteShort; cacheWriteLong; output; reasoning }
```

The four input fields are disjoint. `reasoning` is the share of `output` spent thinking, kept for display; it is not added again when pricing.

| Field | `claude-api` (Messages `usage`) | `openai-api` (Responses `usage`) |
|---|---|---|
| `inputUncached` | `input_tokens` | `input_tokens − input_tokens_details.cached_tokens − input_tokens_details.cache_write_tokens` |
| `cacheRead` | `cache_read_input_tokens` | `input_tokens_details.cached_tokens` |
| `cacheWriteShort` | `cache_creation.ephemeral_5m_input_tokens` | `input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` |
| `cacheWriteLong` | `cache_creation.ephemeral_1h_input_tokens` | `input_tokens_details.cache_write_tokens_details.ttl_12h_tokens` |
| `output` | `output_tokens` | `output_tokens` |
| `reasoning` | `output_tokens_details.thinking_tokens` | `output_tokens_details.reasoning_tokens` |

If a provider reports a cache-write total without the per-lifetime split, the adapter books it under the lifetime the request asked for. Dollars are `costUsd(model, usage)` from `src/core/pricing.ts`, and adapters do no price arithmetic of their own.

### `claude-api` adapter

Field names below were checked against `@anthropic-ai/sdk` 1.17.0 typings.

- Client: `new Anthropic({ maxRetries: 0 })`. Retries happen in the clearance gate (section 6), which retries only `rate-limited`, `overloaded` and `transient`, so credit, spend-limit and auth errors surface on the first response. The factory passes `ANTHROPIC_API_KEY` when it is set; otherwise the SDK uses an `ant auth login` profile. Unavailable when neither exists (`hasAntProfile` in `src/engines/factory.ts` mirrors the SDK's config folder lookup).
- Call: `client.messages.stream({...}, { signal }).finalMessage()`. Streaming keeps long chapters clear of HTTP timeouts.
- `system`: one text block holding `prefix`, with `cache_control: { type: "ephemeral", ttl: "5m" | "1h" }`. Omitted when `prefix` is empty.
- `messages`: one user message holding `body`. No assistant prefill.
- `output_config`: `{ effort }`, plus `format: { type: "json_schema", schema }` when `json` is set. No tools and no `tool_choice`.
- `thinking`:

  | Request | Sonnet 5.5 | Haiku 5.5 | Opus 5.5 |
  |---|---|---|---|
  | `adaptive` | `{ type: "adaptive" }` | `{ type: "adaptive" }` | `{ type: "adaptive" }` |
  | `off` | `{ type: "between_tools" }`, effort `high` or below | `{ type: "disabled" }`, effort `high` or below | rejected before any call (`invalid-request`) |

- Result: `stop_reason` `end_turn` gives `ok`; `refusal` gives `refusal` with `stop_details.category`; `max_tokens` and `model_context_window_exceeded` give `truncated`. Text is the concatenated `text` blocks; thinking blocks are ignored.
- Errors:

  | SDK error | Kind |
  |---|---|
  | `APIUserAbortError` | `aborted` |
  | `CredentialsError`, 401, 403 | `auth` |
  | 402, `type: "billing_error"`, or a 400 whose message matches "credit balance is too low" | `credit-exhausted` |
  | `errorCode: "enforced_spend_limit_reached"` (429), or a 400 whose message names a spend or usage limit | `spend-limit` |
  | other 429 | `rate-limited`, with `retry-after` |
  | 529, 503 | `overloaded` |
  | other 400, 404, 413, 422 | `invalid-request` |
  | connection errors, timeouts, other 5xx | `transient` |

### `openai-api` adapter

Field names checked against `openai` 7.69.0 typings.

- Client: `new OpenAI({ apiKey, maxRetries: 0 })`; retries happen in the clearance gate. Unavailable when `OPENAI_API_KEY` is not set.
- Call: Responses API with `store: false`.
- `input`: a leading `developer` message whose `input_text` part holds `prefix` and carries `prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" | "12h" }`, then a `user` message holding `body`. Top-level `instructions` is not used, because it is never cached on GPT-6.2+.
- `reasoning: { effort }`. Thinking `off` maps to effort `"none"`.
- `text.format: { type: "json_schema", name, schema, strict: true }` when `json` is set. `max_output_tokens` from the request.
- Result: an output part of type `refusal`, or `status: "incomplete"` with `incomplete_details.reason: "content_filter"`, gives `refusal`. `incomplete` with `max_output_tokens` gives `truncated`. `status: "failed"` is thrown as an `EngineError` mapped from `response.error.code`.
- Errors: `APIUserAbortError` is `aborted`. 401 and 403 are `auth`. A 429 with code `insufficient_quota` or `credit_balance_exhausted` is `credit-exhausted`. A code ending in `_spend_limit_exceeded` is `spend-limit`. Other 429s are `rate-limited`. 400, 404 and 422 are `invalid-request`. The rest is `transient`.

### Effort and thinking defaults

Set explicitly on every request; no call relies on a provider default.

| Use | Model | Effort | Thinking |
|---|---|---|---|
| translate, eval, style guide, voices | `claude-sonnet-5-5` | `medium` | adaptive |
| prepass, learn term extraction, align check | `claude-haiku-5-5` | `low` | off |
| fallback after a refusal | `gpt-6.2-sol` | `medium` | adaptive |
| judge (`eval --judge`) | the fallback choice if that engine is usable, else the translate choice | `medium` | adaptive |

`claude-opus-5-5` and `gpt-6-luna` are in the price table and can be chosen with `--model` or in the config. The eval is how the owner decides whether a different model or effort is worth its price.

## 7. Price table

`src/core/pricing.ts` is the only file with prices. `PRICES_AS_OF` records the date they were checked (2026-12-03). USD per million tokens:

| Model | Input | Output | Cache read | Write short | Write long | Notes |
|---|---|---|---|---|---|---|
| `claude-opus-5-5` | 4 | 20 | 0.20 | 5 | 8 | |
| `claude-sonnet-5-5` | 2 | 10 | 0.10 | 2.50* | 4 | |
| `claude-haiku-5-5` | 0.10 | 0.50 | 0.01 | 0.125* | 0.20* | Above 100k prompt tokens: 0.50 / 2.50 |
| `gpt-6.2-sol` | 2 | 10 | 0.10 | 2.50 | 5 | Prompts up to 272k only |
| `gpt-6-luna` | 0.10 | 0.50 | 0.01 | 0.125* | 0.25* | |

Values marked * are not in the brief. They are derived from the provider's usual multipliers and should be confirmed when prices are next checked. `BATCH_MULTIPLIER = 0.5` is in the table for when batch arrives; v1 never passes it.

`ModelId` is the set of keys of this table. A model with no price cannot be configured, which is what keeps the meter honest.

## 8. Run controller

Defined by `src/core/run.ts`, implemented in `src/run/`. It takes a list of jobs and a worker and knows nothing about chapters, providers or terminals. learn, prepass, translate and eval each hand it a `Step` (jobs, worker, optional `finish`).

A worker does one job end to end, saves the result and its ledger rows, and returns the cost and a mark (`done`, `flagged`, `refused`, `blocked`). It throws an `EngineError` when the engine failed.

### States

```
idle ─start─▶ running ─pause / budget / pausing error─▶ draining ─in-flight reaches 0─▶ paused
                 ▲                                          │                             │
                 └──────────────────── resume ──────────────┴─────────────────────────────┘
running, draining or paused ─stop─▶ stopping ─aborts settled─▶ stopped
running ─no jobs left─▶ (finish runs, still running) ─▶ finished
```

- **Pause is drain.** No new job starts. In-flight jobs finish and are saved, because an aborted Anthropic request is billed anyway. `resume` works from `draining` and from `paused`.
- **Stop is abort.** Every in-flight job's `AbortSignal` fires. Their results are discarded and they stay pending, except a job whose worker already resolved: its row is committed, so it counts as finished. They are counted as `aborted` in the snapshot, with a note that the provider may still bill them; the meter cannot see that spend.
- **Finishing is part of the run.** `finish` (learn's style and voices calls, the eval judge) runs inside the controller once the queue is empty and nothing is in flight, and the run stays `running` until it settles, with `finishing` set on its snapshots. Its calls pass `dispatch` like the jobs' calls: stop aborts its signal and ends the run `stopped`; pause holds its next attempt, and resume lets it go; a paid call the budget cannot cover is held the same way with reason `budget`; a credit, spend-limit or auth error pauses the run with that reason, and resume runs `finish` again, which skips the replies and verdicts it saved. The clearance generation is compared with the step's before `finish` and after it, so a `finish` that moved it (a judge refusal naming minors that the step caught) ends the run `paused` for `clearance-changed`, never `finished`. Each attempt that passes `dispatch` publishes a snapshot first, so its spend shows live.
- **Resume across processes** needs no controller state. The next invocation builds its job list from what the database says is unfinished.

### Dispatch rules

- **Concurrency:** at most `concurrency` jobs in flight (default 4, changeable while running).
- **Cache priming:** with `primeFirst`, the first job runs alone. Once it has finished, the rest fan out and read the prefix it wrote. Without this, the first N parallel requests would each pay the cache-write price.
- **Budget guard:** the budget is a cap on the novel's total recorded spend, across all purposes and runs. Spend is read from the ledger as each call is recorded, so a call counts even when its job then fails. Before starting a job the controller reserves `1.5 × max(job.estimateUsd, average cost so far)` for it and for every job in flight. If `spentUsd + reserves > budgetUsd`, the job does not start. A job expected to cost nothing (a chapter saved as `blocked` without a call) is never held, so spend over the budget cannot stop the run from recording it. The guard is also the `dispatch` hook (`src/run/controller.ts`), which the clearance gate awaits before every physical attempt, a retry or a fallback included: an attempt goes only while the run is `running` and recorded spend plus the reserves fits the budget, read live; each attempt reserves 1.5 × the larger of its own estimate and the average cost per job so far there, in place of what its job held until then (a `finish` call, which runs alone, adds 1.5 × its own estimate), so a fallback on a dearer model is priced as itself (U66) and a cheap estimate never frees room the chapters already showed they need (U73), and the worker books each settled attempt's charge before the next one asks. The hook publishes a snapshot first and then grants the attempt only if the run is still `running`, nothing aborted it and the budget still covers it, so a pause or stop pressed on that snapshot holds the attempt too (U67). An attempt that does not fit, or that comes while the run drains or is paused, is held until resume, when it checks again, or stop, when it is dropped with nothing sent. A run whose remaining attempts are all held is `paused`, with reason `budget` when the budget held them. The owner can raise the budget and resume. Provider spend limits remain the backstop. A budget changed while a run is going (`b`, or the web UI's panel) is saved to `tsuzuki.json` before the controller takes it.
- **Pausing errors:** `credit-exhausted`, `spend-limit`, `auth` and `clearance-changed` put the job back at the front of the queue without counting an attempt and move the run to `draining`, then `paused`, with the provider's message. Nothing fails silently halfway through a book. In-flight jobs of a `clearance-changed` pause drain and save their results with the old stamp, which makes them stale. The run then ends `paused` even on a TTY, because nothing inside the process can fix it and `learn` needs the lock. A run whose own jobs raised the generation (a minors refusal or a flagged re-check on the last job, with no later attempt for the gate to stop) ends the same way, and its `finish` does not run. It prints: `translate paused: raw chapter 212 was flagged for sexual content involving minors. What was learned and noted before that is out of date and is not sent. Run \`tsuzuki learn\`, then \`tsuzuki prepass\`, then run this command again.` A command started while the bundle is stale fails before any call with `What was learned is out of date: <reason>. Run "tsuzuki learn", then "tsuzuki prepass".`, and `status` prints `Learned data: current` or `Learned data: out of date (<reason>). Run tsuzuki learn, then tsuzuki prepass.`
- **Slow-down errors:** `rate-limited` and `overloaded` (after the gate's retries) put the job back at the front, drop effective concurrency to 1 and wait `retryAfterMs` or 30 s before the next dispatch. Each success raises effective concurrency by 1 up to the configured value. A job requeued this way 5 times counts as failed.
- **Other errors:** `transient`, `invalid-request` and non-engine exceptions use up one of the job's `maxAttempts` (default 2); a failed attempt retries ahead of untouched jobs. After that the job is `failed` for this run and stays pending in the database; the command prints each failed job's label and last error when the run ends.
- **Failure streak:** 5 jobs failing in a row with no success between them pauses the run with reason `failures`, so a systematic problem does not walk through the whole book.

### Cost estimates before the first result

`estimateUsd` for a chapter is `costUsd` of: prefix tokens as cache read, `1.2 × source chars + body overhead` as uncached input, and `1.3 × source chars × lengthRatio / 3.5` as output. It only has to be the right order of magnitude; after the first few chapters the measured average replaces it.

## 9. Live status line and controls

The controller publishes a `RunSnapshot` after every change. The CLI renders it; the controller never touches the terminal.

```
translate  ch 412 / 1,180  ████████░░░░░░░░░░ 35%   running · 4 in flight
claude-api · claude-sonnet-5-5 · medium      cache 91%
spent $14.82 of $60.00 · $0.036/chapter · est. total $42.40
flagged 3 · refused 0 · blocked 0 · failed 1
[p] pause  [r] resume  [s] stop  [b] budget  [+/-] concurrency
```

- Redrawn on every snapshot and at least every 250 ms, on stderr, by moving the cursor up over the previous block.
- `cache 91%` is `cacheRead / (cacheRead + cacheWrite + inputUncached)` for this run, from the ledger. A value near zero means the prefix is not caching (too short for the model's minimum, or not byte-stable).
- Dollar amounts get a `~` prefix when any of the spend is an estimate.
- When paused, the fifth line is replaced by the reason, in plain words: "paused: budget reached ($60.00). Press b to raise it, r to resume, s to quit."
- Keys (stdin in raw mode): `p` pause, `r` resume, `s` stop (asks for a second `s` when jobs are in flight or the run is finishing), `b` reads a dollar amount and calls `setBudget`, `+`/`-` change concurrency. Ctrl-C once pauses; twice stops.
- Progress (`ch 412 / 1,180` and the bar) counts saved jobs only; failed and aborted jobs stay pending.
- Without a TTY there are no keys. One plain line is printed every 10 saved jobs and on every state change. SIGINT once pauses, twice stops.

"Credit left this cycle" from the research mock-up is not shown: neither provider exposes it in real time, and a number computed from one novel's ledger would mislead.

## 10. QC, glossary matching and refusals

### QC checks

`runQc` is a pure function of the source chapter, the output, the matched glossary entries and the config. A chapter with any `flag` finding is saved as `flagged`; `warn` findings are stored and shown but do not change the status.

| Check | Rule | Severity |
|---|---|---|
| `empty` | Output is blank | flag |
| `truncated` | The engine result was `truncated` | flag |
| `refusal-text` | Output is under 15% of the expected length and its first 300 characters match a refusal pattern ("I can't", "I cannot", "I'm unable to", "I won't", "I am not able to", "cannot assist/help/translate") | flag |
| `leftover-cjk` | Any Han, Hiragana, Katakana or Hangul character in the output. Up to 5 samples are stored | flag |
| `glossary-missing` | A matched entry's `rendering` and every `acceptedRenderings` item are absent from the output (case-insensitive, on word boundaries) | flag if the entry is locked, warn if provisional |
| `paragraph-ratio` | Output paragraphs ÷ source paragraphs outside `qc.paragraphRatio` (0.6–1.6) | flag |
| `length-ratio` | Output chars ÷ source chars outside `learned.lengthRatio × qc.lengthRatioBand` (0.5×–1.8×) | flag |

Flagged chapters keep their text and appear in the output. `translate --retry-flagged` retranslates only those.

### Glossary matching

`matchGlossary(text, glossary)` returns the entries present in a chapter, with counts. An entry's forms are its `source` plus its `aliases`.

All languages: forms are tried longest first, scanning left to right, and a matched span is consumed, so a short form inside a longer match is not counted.

- **Chinese:** forms shorter than 2 characters never match unless the entry sets `allowShort`. Longest-first is what stops 王明 from firing inside 王明月 when both are entries.
- **Korean:** a form matches only at the start of a word (the character before it is not Hangul) and only when it is followed by a non-Hangul character or by one of a fixed list of particles and then a non-Hangul character (이/가, 은/는, 을/를, 의, 에, 에게, 에서, 와/과, 도, 만, 로/으로, 부터, 까지, 처럼, 보다, 한테, 께, 께서, 야/아, 이다, 라고/이라고, 님, 씨). So 철수가 and 철수는 match 철수, and 철수레 does not. Minimum 2 syllables unless `allowShort`. Glossary terms keep their full observed form (names such as 김민아 end in a particle syllable); particles are only skipped in the text. When merging, a form that is another observed form plus a particle with the same rendering (철수가 next to 철수) counts for that form, and an existing entry for the longer form is dropped only when it is a provisional prepass entry with that same rendering. A human, manual or locked entry stays, and so does one with another rendering (김민아 "Kim Mina" next to 김민 "Kim Min").
- **Japanese:** matching runs on the text with readings removed (`強敵[とも]` is matched as 強敵); the prompt still shows `base[reading]`. A katakana form must not touch more katakana on either side (アル does not match inside アルバート). Minimum 2 characters unless `allowShort`.

### Refusals

1. **Detect.** An `EngineResult` of kind `refusal` (Anthropic `stop_reason: "refusal"`, OpenAI refusal part or content filter), or a `refusal-text` QC finding on an `ok` result.
2. **Retry once on the fallback engine,** if one is configured and usable and is not the primary's engine, with the same prompt. The gate rejects it when the clearance generation moved since the prompt was built (a neighbour or the chapter itself was flagged meanwhile), and the primary's call stays in the ledger. A refusal whose reason names minors, children or underage content is final (for Anthropic the reason is `stop_details.explanation` when it is non-empty, otherwise the returned text, capped at 1000 characters): no fallback, the chapter is flagged `minorsInSexualContent` through `blockForMinors` (by the gate, or by the worker for a refusal written as plain text), and it is saved as `blocked` with the cost of the calls made.
3. **Flag and continue.** If the fallback also refuses, or there is none, the chapter is saved as `refused` with the engines that refused it, and the run moves on. Every call, including the refused ones, is in the ledger. The row is saved after the primary's refusal, before the fallback asks, with the fallback as `unasked`; a run stopped or failed meanwhile leaves it so, and the next plain run sends the chapter to the fallback alone, finishing the route the owner confirmed. Once every engine on its route has refused it, a refused chapter is not sent again, except by `translate --retry-refused` (owner decision), which sends it only to a configured engine that has not refused it yet: the one fallback retry, for a chapter refused while that engine was missing.

The hard rule: Tsuzuki never tries to get around a refusal. It does not reword the prompt, split the chapter, add framing, or try further models. The one fallback retry exists because providers draw the line for ordinary adult fiction in different places, not to defeat a refusal.

Sexual content involving minors is never sent for translation at all. The rule: **a raw chapter without clean notes is sent to nothing except the content check itself, and nor is anything derived from it.** Clean notes exist, are not flagged `minorsInSexualContent`, and are not `checkRefused`; `isSendable` (`src/knowledge/shared.ts`) is true only when every raw chapter in a range has them, and is false for an empty, reversed or non-integer range. The prepass (or learn's and `align --verify`'s own check) sets `minorsInSexualContent` from the raw text, and translate saves such a chapter, or one whose check was refused, as `blocked` without calling any engine, primary or fallback. Neither its raw tail nor its summary goes into a neighbouring chapter's context, and nor does an unchecked chapter's tail.

A chapter can become unsendable after something was derived from it (a provider's minors refusal, a reimport and its re-check). Three rules keep anything derived from it out of every later request ([ADR 0001](adr/0001-clearance-generation.md)):

1. **Build rule.** Derived data is built only from raw chapters that are sendable when it is built (`isSendable`), and from derived data that is current when it is read.
2. **Stamp rule.** The store keeps a counter, `meta.clearance_generation`, and raises it inside the same transaction as any write that could make existing derived data wrong. Everything derived carries the generation its builder read before it read any input: the learned bundle (`meta.learned_generation`), notes (`chapter_notes.generation`), translation rows (`translations.generation`) and each request (`EngineRequest.generation`). A stamp is current when it equals the counter. Stale data is never repaired or re-cleared; it is rebuilt. Reply caches (learn's `learn:reply:*`, notes' `prompt_hash`, the judge's `eval-judge:*`) need no stamp: a reply is a function of its prompt, and the prompt is built now from data that is sendable now.
3. **Gate rule.** `clearanceGate` checks the request's stamp against the counter before every physical attempt, inside the retry loop (section 6).

| Event | Where | Reason saved in `meta.clearance_reason` |
|---|---|---|
| A raw chapter's notes go from clean to not clean (flagged for minors, or check refused), including a clean copy of its text that the flag spreads to | `saveNotes` | `raw chapter N was flagged for sexual content involving minors` (`raw chapters N, M were …` for several) or `the content check of raw chapter N was refused` |
| A refusal naming minors flags its subjects, once for all of them | `blockForMinors` | `raw chapters N, M were flagged for sexual content involving minors` |
| An existing chapter on either side is replaced with a different text or title, or removed | `replaceChapters` | `raw chapters were reimported with changed text` (or `human`) |
| The saved alignment's ranges differ from the stored ones | `saveAlignment` | `the alignment changed` |
| The holdout start changes from one saved value to another | `setHoldout` | `the holdout changed` |

A chapter flagged at its first check, a chapter gaining clean notes, appended chapters, `align --verify` marking a group `verified` and the first `setHoldout` do not raise it. `saveNotes` refuses to replace notes that are not clean with clean ones: a flag clears only when a raw reimport changes the text and deletes the notes.

A block belongs to the text, not to the index. When notes that are not clean are saved (by `saveNotes` or `blockForMinors`), the chapter's text hash and flags go into `blocked_texts` in the same transaction, and every other raw chapter with that exact text that is clean or unchecked gets the same flags. Clean notes saved later for a blocked text are stored with its flags instead, and any later import that brings that text back, at any index, gets them too, so neither a second copy in the book nor a reimport of the old file is a way around them. A minors entry in `blocked_texts` is never downgraded to a refused check. The bundle's stamp vouches for what Tsuzuki wrote at that generation; files the owner puts into `learned/` by hand, including ones copied from another novel folder, are the owner's content, like a `manual` entry. `setMeta` refuses the reserved keys, so nothing goes around these methods.

### Refusals naming minors

One mechanism handles them for every request: the clearance gate (section 6). Each request names its `subjects`, the raw ranges whose text or paired human text it carries:

| Request | Subjects |
|---|---|
| translate, eval translate | the target chapter |
| content check | the chapter |
| learn terms | the group's raw range |
| style | every sampled group's raw range |
| voices | groups whose human text supplied a line, and groups whose terms named a listed character |
| `align --verify` | the group's whole raw range |
| eval judge | the group's raw range |

When a reply refuses for minors (a refusal, or a reply to a JSON request that names minors and is not the schema's object), the gate calls `recordMinorsRefusal` before it returns the result. Its `blockForMinors` is one transaction: the prompt's `refusalKey` goes into `refused_prompts`, every subject chapter is flagged `minorsInSexualContent` (notes are created where there are none), the flag spreads to copies of the same text, and the generation is raised once if any chapter lost clean notes (flagging only unchecked or already blocked chapters raises nothing, since nothing was derived from them). A database failure rolls all of it back, so either every subject is flagged or none is; `recordMinorsRefusal` then throws `clearance-changed`, so the run pauses at once and no retry in it sends the prompt again. Since nothing was recorded, the next run may send that one refused prompt once more (no other chapter's text goes with it), and the refused call itself is missing from the ledger. From then on those chapters are blocked for every purpose and model choice without a call: the gate rejects any request whose subjects include one, so a pending content check of an unchecked copy is not sent either (the prepass ends that job `blocked`). `translate`, `eval` and `prepass` stop until `learn` and `prepass` have rebuilt everything from what is sendable, which replays cached replies. The same prompt is never sent again, on any engine, model, effort or thinking mode, even under a new generation. Callers do no flagging of their own, with one exception: translate's request is not JSON, so the worker checks its reply for a refusal written as plain text and records it through the same `recordMinorsRefusal`. Learn's `cachedCall` and the prepass only read whether the gate recorded the refusal; `cachedCall` also refuses a recorded prompt itself, before any call. A voices prompt whose listed characters are all manual entries no group observed has no subjects, so its refusal flags nothing; every later learn then fails with a message telling the owner to change those manual entries, since the prompt cannot be sent again as it is. `align --verify` and `learn` likewise never send a group that is not sendable (section 4).

**Known limit (A28, owner decision).** A translate request also carries context: example passages, the previous chapter's tail and the recent summaries. A refusal of the whole request cannot be attributed to one of them, so only the target chapter is flagged. Flagging every context source would block clean chapters on every refusal, and each of them passed its own content check. The orchestrator declined that change; it is the owner's call whether to revisit it. A group's human text is cleared by its own raw range only, so it is as safe as the alignment: a misaligned group can carry the translation of a neighbouring raw chapter. There is no flag or config option to override this.

**Known limit: refusals without a reason.** A refusal that names no reason (the Anthropic adapter's detail is then `stop_reason: refusal`) cannot be attributed to minors, so it blocks nothing: the content check and translate settle it (`checkRefused`, `refused`), while a learn request refused that way fails its job and is asked again by the next `learn`. Treating every unexplained refusal as one naming minors would block chapters on every refusal.

## 11. Eval

The holdout is the last `holdout` (default 8) aligned groups with a human side. `learn` never sees them, so the glossary, style guide and examples used for the eval carry nothing from those chapters.

`tsuzuki eval` runs the holdout's raw chapters through exactly the translate pipeline (same prompt builder, worker, QC and refusal handling) with purpose `eval`, then publishes its report. A stale eval row is restamped or translated again, as for translate (section 4). The report is built only from released rows (`releasedTranslation`): a row that is still stale when the report is written is not in it.

- **Cost:** measured dollars per chapter and per 1,000 source characters, cache hit share, and the projected cost of the rest of the book. This is the first real number the owner sees.
- **Deterministic scores per chapter:** QC findings and share of locked glossary entries rendered correctly. Length ratio, chrF and the judge are scored once per aligned group (its machine chapters joined, against its human chapters): length ratio against the human version, and chrF (character n-gram F-score, n = 1..6, implemented locally) against the human version.
- **Judge scores** (`--judge`, optional, costs money): one call per aligned group with the raw text, the human version and the machine version. Structured output: accuracy, fluency and style match on 1–5, and a list of specific mistranslations (source snippet, machine rendering, what is wrong). The owner cannot read the source, so this is the accuracy signal. A group that is not sendable, or with an eval row whose generation is not the run's (section 10: its output may echo context flagged since), is not sent; it and any unparsable verdict are listed once under "Judge failures" in the report, even when the group has no machine text or no eval row at all. A judge request's subjects are the group's raw range, so a refusal naming minors flags those chapters (section 10) and a rerun never sends the group again. The generation is checked after every judge response and again before the report is published (`assertClearance`), so the eval ends `paused` for `clearance-changed` and publishes nothing. The dry run's judge count and the report walk the groups with one function (`judgeGroups`), so the plan never counts a group the report would skip.
- **Side by side:** `eval/<runId>/NNNN.md` with the human and machine versions for the owner to read, only for a group whose raw chapters are all clean (a fan translation renders every chapter of its group). A report rewritten in place deletes the side files it wrote before and no longer writes, so a group blocked since loses its file, and `withdrawUnreleased` removes the rest, with the `.md` copy, once the record is no longer current. Other files in the folder are the owner's and stay.
- **Published report:** `eval/report-<runId>.json` (`src/translate/eval-stamp.ts`), one atomic write: the eval step's generation, the report's markdown, its cost numbers with the estimate flag, and each held-out chapter's released eval translation. The `.md` file and the side-by-side files are copies written after it. The web UI reads only the JSON, through `releasedEvalRun`: while its generation is current it shows the whole report and its chapters; otherwise the numbers and chapter statuses alone, and once `withdrawUnreleased` has run the file holds nothing else. The reader's link from a report names the run and shows that run's saved translation, after the block check and only while the report is current.

Running `eval` again with `--engine`, `--model` or `--effort` produces a second report to compare; rows are matched by the requested choice, so a fallback answer still counts for the configuration that asked for it. Every settled judge verdict is checkpointed in `meta` under a hash of the full judge choice (engine, model, effort, thinking) and the prompt, a reply that is not a verdict included (saved as failed, and listed under "Judge failures"), so a resumed eval or a rerun with the same prompt reads it from that cache and never pays for it again, and a different judge choice judges anew. chrF and judge scores are rough; they are for comparing two configurations on the same chapters, not absolute quality.

## 12. EPUB dependency spike

`@storyteller-platform/epub` 1.1.0 works under bun 1.4.0. `spikes/epub.test.ts` runs as part of `bun test` and proves:

- create an EPUB 3 with a Japanese chapter containing `<ruby>`, save, reopen, read title, spine and chapter text;
- append a chapter to the reopened file, save, reopen, read both;
- `Epub.from()` rejects an EPUB 2 file, and `Epub.upgrade(path, { outputPath })` converts it to a copy that reads correctly (fixture: `tests/fixtures/epub2-ko.epub`);
- `Epub.using(MemoryAdapter)` reads without unpacking to disk.

No fallback was needed. Three things the importer must respect:

1. Fan-translation EPUBs are often EPUB 2. Import tries `Epub.from()` and on the EPUB 2 error calls `Epub.upgrade()` with an `outputPath` in a temp folder.
2. `saveAndClose()` on a file opened with `Epub.from()` writes back to that file, and `upgrade()` without `outputPath` rewrites the source. Import only ever calls `discardAndClose()` on the owner's files.
3. Export builds with `Epub.create()` at a temp path and renames the result into place.

If the library breaks on a future bun, the fallback is `@zip.js/zip.js` (already a transitive dependency) plus `linkedom`: read `META-INF/container.xml`, the OPF manifest and spine, and write a minimal EPUB 3 by hand. The importer and exporter are the only code that touches the library.

## 13. Deferred from v1

- **`claude-plan` engine** (Agent SDK on the subscription). `EngineId`, `costIsEstimate` and the `~` in the status line are already there for it. It needs its own adapter and the weekly-percent display.
- **Batch and background modes** (Anthropic Message Batches, OpenAI background). v1 is synchronous with bounded concurrency and prompt caching. Batch changes what pause and stop mean and needs a poller, so it gets its own design.
- **Anthropic server-side `fallbacks`** for refusals. v1 does its one retry across providers, in code, so the ledger shows exactly which model answered at which price.
- **New-term discovery during translation.** The glossary is fixed after the prepass. Unknown terms show up as `leftover-cjk` or in the eval, not as glossary updates.
- **Automatic retranslation loops.** `--retry-flagged` is manual and runs once per invocation.
- **Glossary editing commands.** Edit `learned/glossary.json` by hand, or on the web UI's Glossary page, which saves each change as a `manual` entry.
- **Relearning with the holdout included** after the eval is done (today: `learn --holdout 0` and rerun the prepass).
- **Long-range story memory** beyond the last few chapter summaries.
- **Images, covers and illustrations** from the source EPUB.
- **Exact token counts before sending** (`count_tokens`). Estimates use character counts.
- **Credit left this cycle** in the status line.
- From the brief: scraping, a Google Translate cross-check, fine-tuning, publishing. The web UI is built: `tsuzuki ui`, designed in `docs/ui/DESIGN.md`.
