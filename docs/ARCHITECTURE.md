# Tsuzuki v1 architecture

`docs/BRIEF.md` holds the requirements and the verified research. This document is the design that follows from it. Where the two disagree, the brief wins and this file is wrong.

## 1. Shape of the system

Tsuzuki is a CLI. Each novel lives in its own folder (a workspace). Every command reads and writes that folder and nothing else.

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

Every model call goes through one `Engine` interface. Every multi-chapter command (learn, prepass, translate, eval) runs through one run controller, which is what gives all of them pause, stop, resume, a budget and a status line.

### Modules

| Folder | Owns | Depends on |
|---|---|---|
| `src/core/` | Contracts: domain types, price table, `Store`/`Workspace` interfaces, run types, atomic file write | nothing |
| `src/engines/` | `Engine` contract, fake engine, Claude and OpenAI adapters, engine factory | core |
| `src/store/` | SQLite store, workspace folder, config load/save | core |
| `src/ingest/` | EPUB/folder import, HTML to text, markdown and EPUB output | core |
| `src/text/` | Pure text functions: glossary matching, QC, chapter alignment, chrF | core |
| `src/knowledge/` | align (with optional model check), learn, prepass, and what may be sent right now (`sendable.ts`, section 10) | core, store, text, engines |
| `src/translate/` | Prompt builder, chapter worker, refusal handling, eval | core, store, text, ingest, engines, knowledge (the sendable check) |
| `src/run/` | Run controller and budget guard | core |
| `src/cli/` | Argument parsing, commands, status line, key controls | everything |

Contract files are written by the architect and no builder edits them: `src/core/types.ts`, `src/core/pricing.ts`, `src/core/store.ts`, `src/core/run.ts`, `src/core/fs.ts`, `src/engines/engine.ts`, `src/engines/fake.ts`. If a builder needs a contract changed, they say so instead of working around it.

## 2. CLI

Run as `bun run tsuzuki <command>` or `tsuzuki <command>`. Arguments are parsed with `node:util` `parseArgs`. Every command takes `-C, --dir <novel folder>` (default: current directory).

| Command | What it does | Flags |
|---|---|---|
| `init <dir>` | Creates the workspace and writes `tsuzuki.json` with all defaults spelled out | `--title`, `--author`, `--lang zh\|ko\|ja` (required) |
| `import` | Loads chapters from an EPUB or a folder. Replaces that side | `--raw <path>`, `--human <path>` (one or both), `--min-chars 200` |
| `align` | Pairs raw and human chapters. Prints low-confidence groups | `--verify` (model check of weak groups and the last group), `--set raw:112=human:118-119` (manual, repeatable), `--reset` (drop manual and verified groups), `--show` |
| `learn` | Builds glossary, style guide, examples and voices from aligned pairs outside the holdout | `--holdout <n>` |
| `prepass` | Summary, terms and content flags for raw chapters | `--from`, `--to` (default: holdout start minus `context.summaries`, through the end) |
| `translate` | Translates raw chapters after the human translation | `--from`, `--to`, `--limit <n>`, `--engine`, `--model`, `--effort`, `--budget <usd>`, `--concurrency <n>`, `--retry-flagged`, `--dry-run` |
| `eval` | Translates the holdout without showing the human version, then scores it | `--engine`, `--model`, `--effort`, `--judge`, `--budget`, `--concurrency` |
| `export` | Rewrites `out/chapters/*.md` and rebuilds the EPUB from the database | `--with-human` (prepend the human chapters), `--epub <path>` |
| `status` | Chapter counts by state, spend by purpose and model, flagged chapters, which engines are usable | `--json` |

`--engine`, `--model`, `--effort`, `--concurrency` override the config for one run. `--budget` is written back to `tsuzuki.json`, because the budget is a property of the novel (section 8). `translate --dry-run` prints the job count, the estimated cost and the full prompt for the first chapter, and makes no calls; it validates `--budget` but does not save it.

learn, prepass, translate and eval all show the status line and accept the key controls. Resuming is running the same command again: finished chapters are skipped.

`translate` rebuilds the EPUB every 25 saved chapters and whenever the run pauses, stops or finishes.

## 3. Workspace on disk

```
<novel>/
  tsuzuki.json            config (NovelConfig). Hand-editable.
  tsuzuki.db              SQLite, WAL mode, 5 s busy timeout. Chapters, alignment, notes, translations, ledger, runs.
  tsuzuki.lock            { pid, command, startedAt } while import, align, learn, prepass, eval or
                          translate (not --dry-run) runs. A second one refuses; a dead pid's lock is replaced.
                          status, export and translate --dry-run take no lock.
  learned/
    glossary.json         Glossary. Hand-editable: change a rendering, lock an entry. An entry the
                          owner adds gets origin `manual`; every other entry carries its `basis`.
    style-guide.md        One page of markdown. Hand-editable.
    style-basis.json      Basis of the style guide: the groups it was written from
    examples.json         ExamplePassage[], each with `raw`, the range of its aligned group
    voices.json           VoiceSheet[], each with the basis of its call
    stats.json            { lengthRatio }
  out/
    chapters/0412.md      One file per translated chapter, written the moment it is saved.
    <title>.epub          Rebuilt from the database.
  eval/
    report-<runId>.md     Scores and projected cost for one eval run.
    <runId>/0301.md       Human and machine versions side by side.
```

Two rules decide where data lives. State that a program queries and that must survive a crash goes in SQLite. Things the owner should be able to read and edit go in files under `learned/`. Nothing lives in both. `out/` is derived and can always be regenerated with `export`.

The glossary is a file because it is small (a few thousand entries, loaded once per run and matched in memory) and because the owner correcting a name is the most likely manual edit.

### SQLite schema

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);   -- schema_version (2), holdout_raw_from, resumable intermediate results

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
  basis_json TEXT);                     -- Basis of summary and terms; NULL for notes saved before schema 2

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
  detail_json TEXT NOT NULL,                                -- the status-specific fields of Translation (with the prompt's basis)
  usage_json TEXT NOT NULL, cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL,
  created_at TEXT NOT NULL);
CREATE UNIQUE INDEX translations_current ON translations (raw_idx, purpose) WHERE is_current = 1;

CREATE TABLE ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, at TEXT NOT NULL,
  purpose TEXT NOT NULL, raw_idx INTEGER, engine TEXT NOT NULL, model TEXT NOT NULL,
  input_uncached INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write_short INTEGER NOT NULL, cache_write_long INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
  cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL, outcome TEXT NOT NULL);
```

Opening a schema 1 database adds `chapter_notes.basis_json` (left NULL on existing rows) and records schema 2.

`saveTranslation` inserts the translation, clears the previous `is_current` row and appends the ledger rows in one transaction. That is the "save each chapter atomically" rule. Old translations are kept so a retranslation can be compared with what it replaced.

Reimporting a side compares chapter sha256: a changed or removed chapter clears the alignment and `learn:terms:*` meta, and for raw chapters their notes and current translations; the ledger and older translation rows are kept; new chapters invalidate nothing. A changed or removed human chapter also clears `meta.holdout_raw_from`, so the next learn rebuilds human-origin glossary entries (manual and prepass entries are kept), and eval needs learn to run again.

There is no "running" or "failed" state in the database. A chapter is finished when it has a current row; otherwise it is pending. A crash therefore needs no recovery step.

## 4. Stages

### import

- **EPUB:** spine order is chapter order. EPUB 2 files are upgraded into a temp copy first (section 12). The nav document and spine items with fewer than `--min-chars` characters of text are skipped and listed.
- **Folder:** `.txt`, `.md`, `.html`, `.htm` files, sorted by the first number in the file name, then by name.
- **Text:** HTML goes through `linkedom`. Block elements become paragraphs separated by one blank line. `<ruby>強敵<rt>とも</rt></ruby>` becomes `強敵[とも]`; `<rp>` is dropped. Images and other media are dropped (deferred). The title is the first heading, else `<title>`, else the file name.
- Importing a side replaces it. Importing never writes to the owner's files.

### align

Deterministic and free by default. A dynamic program walks both chapter lists in order and chooses between 1:1, 1:2, 2:1, 1:3, 3:1 and skip-one-side steps. The cost of a step is how far the group's length ratio (English chars per source char) is from the book's median ratio, plus a penalty for anything that is not 1:1. Chapter numbers parsed from titles, when both sides have them, reduce the cost of steps whose numbers agree. Confidence is derived from the step cost and its margin over the next-best step.

`--verify` asks the cheap model whether weak groups (confidence below 0.6, capped at 30) and the last aligned group describe the same events, given the first and last 600 characters of each side. The last group matters most, because it decides which raw chapter translation starts at. Only sendable groups are sent (section 10): a group whose stored notes already block it is left out before the 30 weakest are chosen; right before each call, the group's raw chapters without notes get the content check (the prepass notes call, booked as `prepass`), and a group that is not sendable then is skipped. A skipped group keeps its alignment unchecked, and the command prints how many groups it skipped. `--set` overrides a group by hand and marks it `manual`.

Every `align` run keeps what the owner and `--verify` decided: saved `manual` groups and the new `--set` values are resolved first (a later one drops every earlier one it overlaps on either side, so the new values win), and the winners are then applied once to the fresh automatic pairing, so chapters a narrowed manual group no longer covers go back to the automatic pairing; and a recomputed group with the same ranges as a saved `verified` group stays `verified`, so `--verify` does not pay for it again. `--reset` drops both and starts from the automatic pairing. A reimport clears the alignment, so these never outlive a changed book.

### learn

Uses aligned groups that lie wholly before the holdout. The holdout is the last `holdout` groups that have both sides; `learn` records its first raw index in `meta.holdout_raw_from` when it finishes, so the meta always names the split the saved glossary was built for. When the split changed since the last learn, human-origin glossary entries are rebuilt from the current training groups; manual and prepass entries are kept. The terms are merged into the saved glossary as `sendableGlossary` (section 10) gives it, so an entry or alias whose basis is no longer cleared (a prepass entry of a chapter flagged since, a human entry of a training chapter flagged since) neither takes in a training observation nor is saved again. The style and voices replies are checkpointed in `meta` under a hash of the full translate choice (engine, model, effort, thinking) and the prompt, so a resumed learn does not pay for them again and changing any part of the choice asks again. Learn runs before the prepass, so it checks its own chapters: a training group is a job when its terms are missing or any of its raw chapters has no notes. The job first runs the content check on every unchecked raw chapter of the group (booked as `prepass`), even after one comes back flagged or refused, so no chapter is left unchecked, then marks the group `blocked` if it is not sendable (section 10), and only then makes the terms call. A group that is not sendable gets no terms call, gives no stored terms to the glossary and no style or voice samples; sendability is read again before the glossary merge and the style and voices calls, and the command prints how many groups it left out. Stored terms outlive a split change and a flag, which is why they are filtered too. Only the length ratio, a number never sent, still uses every training group. Learn fails when no training group is sendable.

1. **Terms** (cheap model, one call per aligned group, through the run controller): given the raw and human text, return `Term[]` as structured output. Results are stored in `meta` under `learn:terms:<rawFrom>`, so a rerun skips finished groups.
2. **Glossary** (no model): merge the terms of the sendable groups by normalized source form; each entry's `basis` joins the raw ranges of the groups that named it (and of the entry it grew from). The most frequent rendering wins. An entry is `locked` when it was seen in at least 2 chapters and its winning rendering has at least 80% of the votes; otherwise `provisional` with the alternatives in `note`. Existing `manual` entries are never overwritten.
3. **Style guide and examples** (translate model, one call): 6 aligned 1:1 chapters spread over the training range go in; a one-page style guide and 2–3 example passages come out. Each example must be a verbatim substring of its chapter, checked in code; a failed check falls back to the opening paragraphs of a 1:1 pair. Every example records `raw`, the raw range of the aligned group it came from, and the guide records the ranges of all its samples in `style-basis.json`.
4. **Voices** (translate model, one call): the 12 most frequent `character` entries of the glossary as `sendableGlossary` gives it right before the call (section 10), with sampled lines of dialogue around their names, produce one `VoiceSheet` each. Each sheet records as `basis` the call's whole basis (every entry's basis and every group a line was sampled from), since any sheet may draw on any of them.
5. **Stats** (no model): median English-to-source character ratio over 1:1 pairs, written to `stats.json`.

### prepass

Cheap model, one call per raw chapter, structured output: a summary of at most 120 words written from the raw text, the chapter's terms with suggested renderings, and `ContentFlags`. The human and manual entries of the glossary so far are sent as the cached prefix, so the model reuses the human renderings. The prefix is built right before each call from what `sendableGlossary` gives then (section 10), so an entry whose chapter is flagged mid-run leaves the next call. Prepass entries are left out: notes that copied a provisional rendering would keep it after its chapter is flagged. Each notes row records its `basis`: the chapter and the bases of the entries in that prefix. Its summary and terms are used only while that basis is cleared; its flags alone decide whether the chapter is clean. A prepass run asks again for a clean chapter whose notes are withheld this way (no basis, or an entry in it flagged since); flagged or refused notes are never asked again.

When the run finishes, new terms from cleared notes (section 10) at or after `meta.holdout_raw_from` are merged into `glossary.json` as `provisional` entries with origin `prepass` (same merge rule as learn; locked and manual entries are untouched). Existing provisional prepass entries are rebuilt from those same notes alone (their saved aliases and rendering are not reused), so one that no clean chapter names any more (its chapter was flagged since, for instance by a provider's minors refusal) is dropped, and its rendering, aliases, `chapterCount` and `firstSeen` come only from clean chapters. Notes of training chapters, which learn's checks also write, are left out, so the cheap model's renderings never compete with the human ones, and a flagged chapter's source terms never reach a prompt. After this the glossary is fixed, which is what lets chapters be translated in any order and in parallel.

The notes call is the content check, and learn and `align --verify` use the same one. A refused check is saved as notes with no summary and no terms, so it is billed once and never asked again: when the refusal names minors it sets `minorsInSexualContent`, otherwise `checkRefused`. The job is marked `refused`, not failed.

A chapter whose flags say `minorsInSexualContent` or `checkRefused` is recorded as `blocked` by translate (reason `minors-in-sexual-content` or `content-check-refused`) and is never sent to any engine (section 10).

### translate

For each pending raw chapter: build the prompt, call the engine, run QC, save, write the markdown file. Details are in sections 5, 9 and 10.

Pending means: in range, with no current `translate` row. With `--retry-flagged`, chapters whose current row is `flagged` are also pending, and their previous QC findings are appended to the body as "the last attempt had these problems". The findings quote that attempt's output (untranslated runs, renderings), which may echo anything its prompt carried, so they are sent only while the row's basis (section 10) is cleared, checked before every attempt; otherwise the retry goes without the note. A glossary-missing finding is also repeated only when the new prompt matches that entry with the same rendering, so the note never contradicts the glossary sent with it. The default range starts at the first raw chapter after the last aligned group with a human side. A pending chapter without prepass notes is not dispatched, because the minors check has not run on it; the command lists it as needing a successful `tsuzuki prepass`. When human chapters are imported but the alignment is empty (a reimport clears it), translate and eval refuse to run and ask for `tsuzuki align`, since every human-covered chapter would otherwise look pending.

### export

Reads current `translate` rows. `done` and `flagged` chapters are included as they are. `refused` and `blocked` chapters get a one-line placeholder so a gap is never silent; a `blocked` placeholder says whether the content check was refused, the chapter was blocked before sending (attempts 0), or it was declined by the provider. A raw chapter without a current row that sits between two exported chapters gets a "not translated yet" placeholder; with `--with-human`, gaps are filled from the first chapter after the human translation. Any `out/chapters/NNNN.md` (at least 4 digits, the only names the chapter writer produces; other files are left alone) without a current `done` or `flagged` translation is deleted, and when no translations remain the default EPUB is deleted too. The EPUB is built fresh in a temp file and renamed over the old one.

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

One method. A request carries the model, effort, thinking mode, `prefix`, `body`, an optional JSON schema, the output cap and the cache lifetime. `complete` resolves with an `EngineResult` (`ok`, `refusal` or `truncated`, each with usage and dollars) or rejects with an `EngineError`. A refusal is a result because it is billed and the pipeline has to react to it; an error means no answer came back.

The engine factory returns `ready` or `unavailable` with a reason. No command assumes a provider exists: `status` shows which engines are usable, and a missing fallback only means refusals are not retried.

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

- Client: `new Anthropic({ maxRetries: 0 })`, wrapped by `withRetries` (`src/engines/factory.ts`), which retries only `rate-limited`, `overloaded` and `transient` up to 4 times, so credit, spend-limit and auth errors surface on the first response. Translate and eval calls pass through it unretried: the chapter worker retries them with the same rule (`retrying`), rebuilding every attempt (section 10). The factory passes `ANTHROPIC_API_KEY` when it is set; otherwise the SDK uses an `ant auth login` profile. Unavailable when neither exists (`hasAntProfile` in `src/engines/factory.ts` mirrors the SDK's config folder lookup).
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

- Client: `new OpenAI({ apiKey, maxRetries: 0 })`, wrapped by `withRetries`. Unavailable when `OPENAI_API_KEY` is not set.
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
running ─no jobs left─▶ finished
```

- **Pause is drain.** No new job starts. In-flight jobs finish and are saved, because an aborted Anthropic request is billed anyway. `resume` works from `draining` and from `paused`.
- **Stop is abort.** Every in-flight job's `AbortSignal` fires. Their results are discarded and they stay pending, except a job whose worker already resolved: its row is committed, so it counts as finished. They are counted as `aborted` in the snapshot, with a note that the provider may still bill them; the meter cannot see that spend.
- **Resume across processes** needs no controller state. The next invocation builds its job list from what the database says is unfinished.

### Dispatch rules

- **Concurrency:** at most `concurrency` jobs in flight (default 4, changeable while running).
- **Cache priming:** with `primeFirst`, the first job runs alone. Once it has finished, the rest fan out and read the prefix it wrote. Without this, the first N parallel requests would each pay the cache-write price.
- **Budget guard:** the budget is a cap on the novel's total recorded spend, across all purposes and runs. Spend is read from the ledger as each call is recorded, so a call counts even when its job then fails. Before starting a job the controller reserves `1.5 × max(job.estimateUsd, average cost so far)` for it and for every job in flight. If `spentUsd + reserves > budgetUsd`, the job does not start. When nothing is in flight and the next job still does not fit, the run pauses with reason `budget`. The owner can raise the budget and resume. Provider spend limits remain the backstop. Paid calls outside the controller (align --verify, learn's style and voices calls, the eval judge) start only when recorded spend + 1.5 × the call's estimate fits the budget; one that does not fit ends the run `paused` with reason `budget`.
- **Pausing errors:** `credit-exhausted`, `spend-limit` and `auth` put the job back at the front of the queue without counting an attempt and move the run to `draining`, then `paused`, with the provider's message. Nothing fails silently halfway through a book.
- **Slow-down errors:** `rate-limited` and `overloaded` (after the factory's or the chapter worker's own retries) put the job back at the front, drop effective concurrency to 1 and wait `retryAfterMs` or 30 s before the next dispatch. Each success raises effective concurrency by 1 up to the configured value. A job requeued this way 5 times counts as failed.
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
- Keys (stdin in raw mode): `p` pause, `r` resume, `s` stop (asks for a second `s` when jobs are in flight), `b` reads a dollar amount and calls `setBudget`, `+`/`-` change concurrency. Ctrl-C once pauses; twice stops.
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
2. **Retry once on the fallback engine,** if one is configured and usable and is not the primary's engine, with the same prompt, except that the context is rebuilt so it leaves out any neighbour blocked since the primary call. A refusal whose reason names minors, children or underage content is final (for Anthropic the reason is `stop_details.explanation` when it is non-empty, otherwise the returned text, capped at 1000 characters): no fallback, and the chapter is saved as `blocked` with the cost of the calls made. The same holds when the chapter's own notes were flagged `minorsInSexualContent` (or `checkRefused`) while the primary call ran: the notes are read again before the fallback is sent.
3. **Flag and continue.** If the fallback also refuses, or there is none, the chapter is saved as `refused` with the engines that refused it, and the run moves on. Every call, including the refused ones, is in the ledger.

The hard rule: Tsuzuki never tries to get around a refusal. It does not reword the prompt, split the chapter, add framing, or try further models. The one fallback retry exists because providers draw the line for ordinary adult fiction in different places, not to defeat a refusal.

Sexual content involving minors is never sent for translation at all. The rule: **a raw chapter without clean notes is sent to nothing except the content check itself, and nor is anything derived from it.** Clean notes exist, are not flagged `minorsInSexualContent`, and are not `checkRefused`; `isSendable` (`src/knowledge/shared.ts`) is true only when every raw chapter in a range has them, and is false for an empty, reversed or non-integer range. The prepass (or learn's and `align --verify`'s own check) sets `minorsInSexualContent` from the raw text, and translate saves such a chapter, or one whose check was refused, as `blocked` without calling any engine, primary or fallback. Neither its raw tail nor its summary goes into a neighbouring chapter's context, and nor does an unchecked chapter's tail.

A chapter can become unsendable after something was derived from it (a provider's minors refusal, a reimport and its re-check). So every derived artifact records its `basis`, the raw ranges it was built from, directly or through other derived data: a glossary entry (the groups or prepass notes that named it), notes (the chapter and the bases of the entries in its content check's prefix), an example (`raw`, its aligned group), the style guide (`style-basis.json`), a voice sheet (its whole call), and a translation row (everything its prompt carried: the chapter, the tail's chapter, the summaries' bases and those of everything in the prefix and the per-chapter glossary). `isCleared` is true only when a basis is a list of valid ranges that are all sendable now; a missing or malformed one, as in files and rows an older Tsuzuki wrote, is never cleared. One module, `src/knowledge/sendable.ts`, decides what may be sent from this: `sendableGlossary` keeps manual entries (the owner wrote them), keeps every other entry only while its basis is cleared, and rebuilds every provisional `prepass` entry as a prepass merged now would make it, from the cleared notes at or after `meta.holdout_raw_from`, dropping it when none names it; `sendableLearned` adds the style guide only while its basis is cleared (else "(none)"), the voice sheets whose basis is cleared, and the examples with an integer `rawIndex` inside a valid `raw` range that is sendable. Every request built from derived data goes through it at the moment of the call: the translate prefix and per-chapter glossary (also in `--dry-run`), the content check's prefix, learn's glossary merge and voices call. Summaries come only from notes whose basis is cleared, the `--retry-flagged` note only from a row whose basis is cleared, and the judge only sees eval rows whose basis is cleared. So a term, alias, rendering, voice, style note, summary or quoted output that came from a chapter flagged later is not sent, even before the next learn or prepass; it comes back only when learn or the prepass rebuilds it from what is sendable. Translate checks all of this again right before every attempt that goes to a provider (primary, fallback, and each retry after a rate limit or transient error, which the chapter worker makes itself instead of `withRetries`), rebuilding the context and, when the style guide, examples, voices or glossary changed, the prefix and its hash. So anything whose chapter is blocked mid-run, even during a backoff, leaves every later attempt; when the chapter itself is blocked before an attempt, nothing more is sent and it is saved as `blocked`. A saved row's `prefixHash` and `basis` are those of the attempt that produced it. `eval --judge` sends a group only when its whole raw range is sendable at judge time and its rows' bases are cleared; a saved eval translation is no clearance. When a provider refuses a chapter for minors, translate also sets `minorsInSexualContent` on that chapter's notes. From then on it is blocked for every purpose and model choice without a call, and everything derived from it stays out of every prompt, until a raw reimport changes the text and deletes the notes. `align --verify` and `learn` likewise never send a group that is not sendable (section 4). A group's human text is cleared by its own raw range only, so it is as safe as the alignment: a misaligned group can carry the translation of a neighbouring raw chapter. There is no flag or config option to override this.

## 11. Eval

The holdout is the last `holdout` (default 8) aligned groups with a human side. `learn` never sees them, so the glossary, style guide and examples used for the eval carry nothing from those chapters.

`tsuzuki eval` runs the holdout's raw chapters through exactly the translate pipeline (same prompt builder, worker, QC and refusal handling) with purpose `eval`, then writes `eval/report-<runId>.md`:

- **Cost:** measured dollars per chapter and per 1,000 source characters, cache hit share, and the projected cost of the rest of the book. This is the first real number the owner sees.
- **Deterministic scores per chapter:** QC findings and share of locked glossary entries rendered correctly. Length ratio, chrF and the judge are scored once per aligned group (its machine chapters joined, against its human chapters): length ratio against the human version, and chrF (character n-gram F-score, n = 1..6, implemented locally) against the human version.
- **Judge scores** (`--judge`, optional, costs money): one call per aligned group with the raw text, the human version and the machine version. Structured output: accuracy, fluency and style match on 1–5, and a list of specific mistranslations (source snippet, machine rendering, what is wrong). The owner cannot read the source, so this is the accuracy signal. A group that is not sendable, or whose eval rows have a basis that is not cleared (section 10: their output may echo context flagged since), is not sent; it and any unparsable verdict are listed once under "Judge failures" in the report, even when the group has no machine text or no eval row at all.
- **Side by side:** `eval/<runId>/NNNN.md` with the human and machine versions for the owner to read.

Running `eval` again with `--engine`, `--model` or `--effort` produces a second report to compare; rows are matched by the requested choice, so a fallback answer still counts for the configuration that asked for it. Judge verdicts are checkpointed in `meta` under a hash of the full judge choice (engine, model, effort, thinking) and the prompt, so a resumed eval does not pay for them again and a different judge choice judges anew. chrF and judge scores are rough; they are for comparing two configurations on the same chapters, not absolute quality.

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
- **Glossary editing commands.** Edit `learned/glossary.json` by hand.
- **Relearning with the holdout included** after the eval is done (today: `learn --holdout 0` and rerun the prepass).
- **Long-range story memory** beyond the last few chapter summaries.
- **Images, covers and illustrations** from the source EPUB.
- **Exact token counts before sending** (`count_tokens`). Estimates use character counts.
- **Credit left this cycle** in the status line.
- From the brief: scraping, a Google Translate cross-check, a web UI, fine-tuning, publishing.
