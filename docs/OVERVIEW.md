# What Tsuzuki Is and How to Use It

Tsuzuki (*"continuation"*) picks up a Chinese, Korean, or Japanese web novel where a fan translator stopped. Instead of feeding the book through Google Translate, it reads the fan translation to learn how the translator handled names, tone, and character voices, then translates the remaining raw chapters directly from the original language into a readable EPUB.

## How it works, step by step

After creating a folder for a novel (`tsuzuki init`), you run six short steps, in the terminal or in your browser with `tsuzuki ui`:

1. **Import (`tsuzuki import`)** — Loads your raw novel and the fan translation from an EPUB or a folder of text/markdown/HTML files (PDFs are skipped).
2. **Align (`tsuzuki align`)** — Matches raw chapters to fan-translated chapters, even when the translator split or combined chapters, so Tsuzuki knows where to pick up.
3. **Learn (`tsuzuki learn`)** — Studies the matched chapters to build a character/term glossary, a one-page style guide, example passages, and character voice notes (holding back the last 8 chapters as a test).
4. **Prepass (`tsuzuki prepass`)** — Skims every raw chapter with a fast, inexpensive model to note short chapter summaries, new names, and safety flags before full translation begins.
5. **Translate (`tsuzuki translate`)** — Translates the remaining raw chapters one by one using the glossary, style guide, and recent summaries, checking each chapter for missing names or glitches and saving it immediately.
6. **Export (`tsuzuki export --with-human`)** — Writes one file per chapter and builds a complete EPUB with the fan translation first and the new chapters seamlessly after it (rebuilt automatically as more chapters finish).

*Optional dress rehearsal:* Before translating a whole book, run `tsuzuki eval`. It translates the 8 held-out chapters blind and writes a report comparing them to the fan translation along with your real cost per chapter.

## How it uses your Claude and OpenAI credits

- **Either provider works on its own.** Tsuzuki uses the monthly API credits included with Claude Ultra and ChatGPT Pro (not your chat subscription login directly). You only need one provider set up to translate a full book.
- **Defaults:** By default, Claude does the work (Sonnet for translating, Haiku for the cheap skim), and OpenAI is only called as a one-time backup if Claude refuses a chapter. If you do not set up OpenAI, refusals simply skip the retry.
- **OpenAI first:** Start a novel with `tsuzuki init --provider openai` to do the work with OpenAI models (`gpt-6.2-sol` and `gpt-6-luna`). No Claude is needed; if you set Claude up later, it becomes the one-time backup for refusals.
- **Keeping costs down:** Tsuzuki reuses the style guide and core glossary in a cached prompt prefix so you are not paying full price to resend them on every chapter. (Half-price overnight batch mode is not in this first version.)

## Watching costs, pausing, and stopping

While `learn`, `prepass`, `eval`, or `translate` runs, you see a live five-line readout: chapters finished, model and cache hit rate, **money spent so far against your budget**, average cost per chapter, estimated total, and any flagged or skipped chapters.

- Press **`p`** (or **Ctrl-C** once) to **pause gently**: no new chapters start, and chapters already in progress finish and save so you do not waste a paid call.
- Press **`r`** to **resume** (or just run the same command again later—finished chapters are skipped automatically).
- Press **`s`** twice (or **Ctrl-C** twice) to **stop immediately**.
- Press **`b`** to raise or lower your dollar budget on the spot (or set it upfront with `--budget 60`). Tsuzuki automatically pauses before starting a chapter that would push you over budget.

## The safety rule in practice

Every raw chapter gets a quick content check before anything else sees it. Tsuzuki follows one hard rule: **sexual content involving minors is never translated and never sent to a backup provider.**

- If a chapter is flagged for this—or if the safety check itself is refused—Tsuzuki never translates it and inserts a one-line placeholder in the EPUB so chapters stay in order without silent gaps.
- If a provider refuses a chapter for another reason (such as explicit adult content), Tsuzuki tries your backup provider once if configured; if still refused, it inserts a placeholder and continues with the rest of the book.
- Rarely, if a chapter that was already used to build notes gets flagged later (or you fix a chapter alignment), Tsuzuki will pause and ask you to re-run `tsuzuki learn` and `tsuzuki prepass` before continuing. That refreshes its notes from saved replies and costs almost nothing.

## What to do first

1. **Link your API credits and get a key:** In the Anthropic Console (linked to Claude Ultra) and/or OpenAI's API dashboard (linked to ChatGPT Pro), generate an API key and set it in your terminal (`export ANTHROPIC_API_KEY=...` or `export OPENAI_API_KEY=...`). For Claude, `ant auth login` also works.
2. **One-time setup:** In the Tsuzuki folder, run `bun install` and `bun link` so the `tsuzuki` command works anywhere. *(Want to practice first with no keys? Put `TSUZUKI_ENGINE=fake` in front of each command in a throwaway folder—it uses made-up text at $0.)*
3. **Run the smoke test:** In the Tsuzuki folder, run `TSUZUKI_SMOKE=1 bun test tests/smoke`. It makes one tiny real call per configured provider (less than a penny) to prove your keys and connection work.
4. **Start small on your first real novel:** Run `init` → `import` → `align --show` → `learn` → `prepass`, then run `eval --budget 10` and translate 5 chapters (`tsuzuki translate --limit 5 --budget 10`) before letting it loose on the whole book.

## Main things to know

- **No real API call has been made yet.** Everything has been tested thoroughly with simulated replies, which is why the tiny smoke test and a 5-chapter test run should come first.
- **Costs start as estimates.** Before chapters finish, projected totals are rough guesses. Once real chapters complete, Tsuzuki replaces guesses with the actual token counts reported by Claude or OpenAI. (Set a spend limit in your provider dashboard too as an extra safety net.)
- **You stay in control of names and style.** You can open `learned/glossary.json` or `learned/style-guide.md` in any text editor to fix a character's name or tone for all future chapters (mark edited glossary entries `"origin": "manual"` so they are always kept).
- **Terminal or browser, your choice.** Run `tsuzuki ui` in the folder that holds your novels and a control panel opens in your browser, with a button for every step, live progress and spend with Pause, Resume and Stop, side-by-side reading and glossary fixes. It runs only on your own Mac and uses the same novel folders and keys as the commands, so you can switch between the two at any time.
