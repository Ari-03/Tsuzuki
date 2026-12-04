# Tsuzuki brief

Tsuzuki (続き, "continuation") is a personal tool that continues an English translation of a Chinese, Korean or Japanese web novel after the fan translation stopped. It learns from the chapters the human translator finished and translates the remaining raw chapters with an LLM.

The owner cannot read the source languages. This brief records decisions and verified research (December 2026). `docs/research-plan-v1.html` and `docs/research-plan-v2.html` have the full write-ups.

## Requirements from the owner

1. **Input:** an EPUB, or a folder of chapter files (`.txt`, `.md`, `.html`). No PDF. The raw novel and the existing fan translation both load this way.
2. **Output:** markdown for each chapter, plus an EPUB that is rebuilt as new chapters arrive.
3. **Two independent providers, either usable alone:** Claude (Anthropic) and OpenAI. The owner pays for Claude Ultra ($200/mo) and ChatGPT Pro 200 ($200/mo). Each plan includes $200/month of API credit for a linked API organization. There are no API keys yet. The tool must not assume either provider exists.
4. **Live cost visibility while translating,** and the ability to **pause, stop and resume** mid-run.
5. **Optional:** a third engine that runs on the Claude subscription through the Agent SDK. It is clearly labeled and off by default.

## Decisions already made (verified)

- **Translate from the raw text directly.** Google Translate is not part of the translator's input. A cross-check against Google Translate is optional and out of scope for v1.
- **Learn from the human translation** by pairing the raw and human chapters for 1..N. That produces:
  - a glossary keyed by the source term (rendering, type, gender, aliases, locked or provisional);
  - a one-page style guide;
  - 2–3 example passages;
  - a voice sheet for each character.

  No fine-tuning.
- **Align chapters first.** Fan translations split and merge chapters (for example, `raw 112 = TL 118a + 118b`).
- **Hold out the last 5–10 human-translated chapters as an eval.** Translate them without showing the model the human version, then compare.
- **Pre-pass over all raw chapters** with a cheap model: terms, characters, and a short summary per chapter written from the raw text. The glossary is fixed before translation starts, so chapters can be translated in parallel or in batches. Each chapter's context comes from:
  - matched glossary entries;
  - raw-derived summaries of the previous chapters;
  - the tail of the previous raw chapter.
- **Prompt layout:** the fixed prefix (style guide, examples, core glossary) comes first and is cached. Per-chapter material goes after the cache breakpoint.
- **Deterministic QC on every chapter:**
  - locked glossary renderings are present;
  - paragraph and length ratio is within bounds;
  - no leftover CJK characters;
  - no refusal. Check both `stop_reason: "refusal"` and refusals written as plain text.

  Retranslate only the flagged chapters.
- **Glossary matching:**
  - Korean particles attach to names (철수가), so strip them.
  - Chinese short names match inside other words, so match the longest form first and enforce a minimum length.
  - Keep Japanese furigana as `base[reading]`.
- **Refusals:** violence is not a documented common trigger. Explicit sexual content is. Sexual content involving minors is a hard no and must never be routed around. Detect refusals, retry once on the fallback engine, flag the chapter, and continue.

## Providers and billing (verified Dec 3, 2026)

| Engine | Auth | Notes |
|---|---|---|
| `claude-api` (primary) | `ant auth login` profile or `ANTHROPIC_API_KEY` from the Console org linked to Ultra | Messages API and Message Batches API (50% off). Credits stop requests when exhausted: "Your credit balance is too low…". Errors are 429 `enforced_spend_limit_reached` and 400 for a user-set limit. |
| `openai-api` (primary) | `OPENAI_API_KEY` from the API org linked to ChatGPT Pro (same email) | Responses API. Background mode (`background: true`, `background_options.completion_window: "2h"/"8h"`) is 30% or 40% off. Whether the Pro credit pays for Batch is unconfirmed. Errors are 429 `credit_balance_exhausted`, `insufficient_quota` and `*_spend_limit_exceeded`. |
| `claude-plan` (optional) | Claude subscription login (`claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN`) | Agent SDK with no tools, `settingSources: []`, a custom `systemPrompt`, and no `ANTHROPIC_API_KEY` in its env. A key there silently moves billing to the API. `total_cost_usd` is only an estimate. Show weekly percent from `rate_limit_event`. It draws on the same weekly pool as interactive Claude use. Anthropic says plan limits "assume ordinary, individual usage". |

The Codex SDK on a ChatGPT login is **rejected**. It is a coding agent whose tools cannot be removed, its terms ban "automatically extracting" output, and OpenAI recommends API keys for automation.

### Prices per million tokens (input / output / cache read)

| Model | Input | Output | Cache read | Notes |
|---|---|---|---|---|
| Claude Opus 5.5 | 4 | 20 | 0.20 | 5m cache write 5, 1h write 8 |
| Claude Sonnet 5.5 | 2 | 10 | 0.10 | 1h write 4 |
| Claude Haiku 5.5 | 0.10 | 0.50 | 0.01 | Applies up to 100k-token prompts; above that, 0.50 / 2.50 |
| Claude Fable 5.2 | 8 | 40 | 0.20 | |
| gpt-6.2-sol | 2 | 10 | 0.10 | 30m write 2.50, 12h write 5. Short context only (≤272k). |
| gpt-6 luna | 0.10 | 0.50 | 0.01 | |

Batch is 50% off on both providers. Store prices in one table in code with a date, so they are easy to update.

### Usage accounting

- **Anthropic:** total input = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`. `input_tokens` excludes cached tokens. Thinking tokens are billed inside `output_tokens`.
- **OpenAI:** `input_tokens` *includes* cached tokens (`input_tokens_details.cached_tokens`) and cache writes (`cache_write_tokens`). Reasoning tokens are included in `output_tokens`. On GPT-6.2+, top-level `instructions` are always uncached, so put the reusable prefix in a leading developer message.
- **Neither provider's usage or cost API is real time.** The live meter has to come from the `usage` returned with each response.

### Stop semantics

- **Anthropic:** an aborted synchronous request is still billed if it was on track to succeed. Pause therefore drains in-flight calls by default, and stop aborts them.
- **Anthropic batches:** cancel is supported. Canceled requests are not billed. Results arrive only when the whole batch ends, so use small batches if you want progress updates.
- **OpenAI batch:** cancel takes up to 10 minutes.
- **Persistence:** save each chapter atomically the moment it finishes. Resume skips chapters that are already done.
- **Budget guard:** the app stops dispatching new chapters before the budget is reached. Provider spend limits are the backstop, and they are not enforced to the cent.

## Stack

- TypeScript and bun. Use the official `@anthropic-ai/sdk` and `openai` packages behind a small `Engine` interface, and `bun:sqlite` for state.
- EPUB: `@storyteller-platform/epub` for read and write (bun compatibility is unverified, so check it first; have a fallback). Use `linkedom` for XHTML.
- No `any`. Prefer inferred types. Lint and format before considering work complete.
- **Tests must not need API keys.** Use a fake engine and small synthetic fixtures in Chinese, Korean and Japanese. A real-API smoke test is opt-in behind an environment variable.

## Out of scope for v1

- Scraping websites. The owner supplies files.
- A Google Translate cross-check.
- A web UI. Use a CLI with a live status line and key controls.
- Fine-tuning.
- Publishing or sharing output.
