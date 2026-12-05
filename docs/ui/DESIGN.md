# Tsuzuki web UI: design

A local control panel for Tsuzuki. It runs on the owner's Mac, in the browser, on the same novel folders the CLI uses. The CLI stays and keeps working. `docs/ARCHITECTURE.md` is still the design of the pipeline; this document only adds the UI on top of it. Where the two disagree about pipeline behaviour, ARCHITECTURE wins.

Companion files: `work-packages.md` (build order), `ACCEPTANCE.md` (what the owner must be able to do at the end) and `round3.md` (the boundaries every page reads through: release, contained open, publish, run end, revision; decided in ADR 0002).

## 1. Decisions in one page

| Question | Decision |
|---|---|
| Framework | TanStack Start 1.170.0 (React 19, Vite 8, Tailwind 4), run on bun 1.4. Verified by a spike (section 2). |
| Where it lives | `ui/`, a bun workspace package (`@tsuzuki/ui`) in this repo. It imports `../../src/...` directly. Nothing is published or copied. |
| How it starts | `tsuzuki ui`: builds `ui/` (about a second), starts `ui/server.ts` on `127.0.0.1:4777`, opens the browser. |
| Shared code | A new `src/app/` layer holds what each command does without a terminal. CLI commands and the UI both call it. Step builders, run controller, clearance gate and budget guard are the existing ones, reached through one function (`driveStep`). |
| Runs | One in-process run manager. At most one activity per novel, holding the novel's lock. Pause drains, stop aborts, resume continues, exactly as the CLI's keys do. |
| Live updates | One Server-Sent Events stream per novel. The first event carries the whole current state, so a reconnect needs no replay. |
| Novel list | A library folder. Every subfolder with a `tsuzuki.json` is a novel. Default: the folder `tsuzuki ui` was started in. |
| Import | Files are uploaded from the browser into `<novel>/imports/<side>/`, and the existing importer reads that folder. The browser never names a path on disk. |
| Keys | Read by the server process from the environment or the `ant auth login` profile, as the CLI does. The UI shows only "ready" or "unavailable" and what to do. No key field exists anywhere. |
| Security | Bound to 127.0.0.1. Every request passes a Host and Origin check. All changes are POST server functions with the framework's CSRF check on top. No CORS headers. No endpoint accepts a file path. |
| Tests | `bun test` for the app layer, run manager, SSE, guard and read models, all on fake engines. A browser test with `playwright-core`, also run by `bun test`, against the production build. No API keys anywhere. |

## 2. Spike: TanStack Start on bun

Done on 2026-12-04 in `<scratchpad>/ui-spike/repo` (a copy of this repo with a `ui/` workspace added). Everything below was run, not read.

### What is current

- TanStack Start 1.0 is stable; the release candidate was September 2025. The npm `latest` of `@tanstack/react-start` is **1.170.0**. Its peer dependencies are `vite >= 8` and React 18 or 19; `engines.node` is `>= 22.12`.
- **Server functions:** `createServerFn({ method }).validator(schema).handler(({ data }) => ...)`. Callable from loaders (SSR) and from the browser (an RPC to `/_serverFn/...`).
- **Server routes:** a route file may carry `server: { handlers: { GET, POST } }` next to or instead of `component`. A handler gets `{ request }` and returns a `Response`, including a streaming one.
- **Middleware:** `src/start.ts` exports `startInstance = createStart(() => ({ requestMiddleware: [...] }))`. Request middleware runs for pages, server functions and server routes. Without a `src/start.ts` the framework installs its CSRF middleware for server functions by itself; with one, `createCsrfMiddleware()` must be added by hand.
- **Bun:** the hosting guide requires React 19 for bun and offers either Nitro's `bun` preset or a custom Bun server that imports the build output. We use the second: no Nitro.
- **Security history to respect:** CVE-2026-102989 (reflected XSS in server-function responses) is fixed in `@tanstack/react-start` 1.168.60 and `@tanstack/start-server-core` 1.169.39; 1.170.0 resolves `start-server-core` 1.169.45. A vulnerability database also lists versions 1.167.68 to 1.167.71 of `@tanstack/react-start` as carrying malicious code (seen as a search result title only, not verified further). So: **pin exact versions, commit `bun.lock`, never use a caret range for the TanStack packages.**

### Versions that worked

| Package | Version |
|---|---|
| bun | 1.4.0 |
| `@tanstack/react-start` | 1.170.0 |
| `@tanstack/react-router` | 1.170.46 |
| `react`, `react-dom` | 19.3.1 |
| `vite` | 8.4.1 |
| `@vitejs/plugin-react` | 6.3.1 |
| `tailwindcss`, `@tailwindcss/vite` | 4.3.5 |
| `zod` | 4.6.7 |
| `playwright-core` | 1.65.2 (Chrome Headless Shell 159, build v1255) |
| `typescript` | 7.0.2 (the repo's) |
| `react-markdown`, `remark-gfm` | 10.1.0, 4.0.1 (current on npm; chosen for rendering reports, **not spiked**) |

### Commands that worked

```sh
# root package.json gets "workspaces": ["ui"]
bun install                         # one lockfile; ui/ deps and root deps both resolve
cd ui
bun --bun vite dev                  # dev server; server code runs on bun
bun --bun vite build                # writes ui/dist/client and ui/dist/server/server.js
bun run server.ts                   # production: Bun.serve on 127.0.0.1
bunx playwright-core install chromium-headless-shell   # once, about 100 MB
bun test ./ui/e2e/flow.e2e.ts       # a browser test under bun's test runner
```

### What was proven, in dev and in the production build

| Claim | Dev (`bun --bun vite dev`) | Production (`vite build` + `bun run server.ts`) |
|---|---|---|
| A server function opens a real workspace with `openWorkspace` (`bun:sqlite`) and returns `store.clearance()`, the chapter count and the config title | yes | yes |
| The same function called from the browser after hydration (RPC) | yes | yes |
| A server function with a zod validator; the handler's `data` type is inferred | yes | yes |
| A server route streams SSE; `curl -N` and a real `EventSource` both receive events | yes | yes |
| The real `createRunController` runs in the server; a POST server function starts it, another pauses it, and the page shows `running` then `paused 2/8` over SSE | yes | yes |
| Server code imports `src/engines/factory.ts` (both SDKs), `src/ingest` (EPUB library, linkedom) and the fake engine | yes | yes |
| A multipart upload to a server route is written to a server-owned folder and read by `importPath` | yes | yes |
| Global request middleware rejects a wrong `Host` and a wrong `Origin` with 403 | yes | yes |
| Tailwind classes are applied (computed colour checked in the browser) | yes | yes |
| The client bundle contains no `bun:sqlite`, SQL, lock or SDK code | n/a | yes (grep over `dist/client`) |
| The listener is on 127.0.0.1 only (`lsof`) | n/a | yes |
| `tsc --noEmit -p ui` passes, with the imported `src/` files checked under the UI's config | yes | |
| The repo's own 384 tests still pass with the workspace added | yes | |

**Result: it works. No alternative to TanStack Start is needed.**

### Traps, each one hit

1. **Vite must run on bun.** Plain `vite dev` runs the server code on node: every page that touches `bun:sqlite` answers 500. Under node the production `server.js` even imports cleanly (routes load lazily) and fails on the first request. Scripts therefore always say `bun --bun vite ...`, and the server reports `Bun.version` on the settings page.
2. **No Vite config is needed for `bun:*`.** The SSR build left `bun:sqlite`, `node:*` and the npm packages as plain imports, and bundled the code from `src/`. Do not add `ssr.external` or `ssr.noExternal`.
3. **The server bundle resolves npm packages at run time**, walking up from `ui/dist/server/` to the root `node_modules`. `ui/` must stay inside this repo; the build is not relocatable. That is fine for a local tool.
4. **The bundle inlines `src/`.** A build is stale as soon as anything in `src/` or `ui/src/` changes. `tsuzuki ui` therefore always builds first.
5. **Dev reloads re-run server modules.** Touching a server file re-evaluated it (a counter went from 1 to 2). In-process state (the run manager) must live on `globalThis`, or a save in dev would orphan a live run.
6. **Bun closes idle connections** (10 s by default). `Bun.serve` needs `idleTimeout: 0` for SSE, and the stream sends a comment line as a heartbeat.
7. **`import handler from "./dist/server/server.js"` fails `tsc`** (no types for build output). Import it through a computed path and narrow the default export with a type guard.
8. **Biome lints build output.** `biome.json` must exclude `ui/dist`, `**/.tanstack` and `**/routeTree.gen.ts`.
9. **`routeTree.gen.ts` is generated** by dev and build, and `tsc -p ui` needs it. Git-ignore it (parallel packages would otherwise conflict in a generated file) and run the UI build before `tsc` in `check`.
10. **A custom `src/start.ts` turns off the automatic CSRF middleware.** Add `createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" })` next to our own guard.
11. **One copy of each module per process.** `ui/server.ts` once imported `configureRuntime` from source and then loaded the bundle, so the process held two copies of the engines. The engines it configured threw the source copy's `EngineError`, and every `instanceof EngineError` in the bundle's run code missed it: a credit, spend-limit or sign-in error never paused a run in `tsuzuki ui`, and rate limits were not retried (ACCEPTANCE criterion 21, round 6). The bundle's entry `ui/src/server.ts` now exports what `ui/server.ts` and the browser-test harness call (`configureRuntime`, `checkRequest`, `denyFraming`, the run `manager`), and `ui/server.ts` takes them from the loaded bundle; it may import only types from source, which `ui/src/server/server-imports.test.ts` checks.
11. **Invalid server-function input answers 500**, not 400. Harmless here; do not build on the status code.
12. **`bun test` ignores `*.e2e.ts` by default** and runs it when the path is given. That is how the browser test stays out of the unit run.
13. **Dev writes `ui/.tanstack/`** (and warned about a failed `chown` in the sandbox). Git-ignore it.

The spike's `server.ts`, `src/start.ts`, `src/server/hub.ts` and SSE route are the starting point for packages P1 and P7; their shape is repeated in sections 4, 6 and 7 because the scratchpad may be gone.

## 3. Layout

```
package.json            "workspaces": ["ui"]; check also builds and type-checks ui/
src/
  app/                  NEW. What each command does, without a terminal (section 4).
  cli/                  Flag parsing and printing only. Calls src/app.
  cli/commands/ui.ts    NEW. `tsuzuki ui`.
  ...                   Everything else unchanged. No contract file changes.
ui/
  package.json          @tsuzuki/ui, exact versions
  vite.config.ts        tailwindcss(), tanstackStart(), viteReact(); host 127.0.0.1, strictPort
  server.ts             Production entry: Bun.serve, static files, the Start handler; runs only the bundle's code
  src/
    server.ts           The server bundle's entry: the Start handler, and the exports ui/server.ts and the harness use
    start.ts            Request middleware: the guard, then CSRF
    router.tsx
    routes/             Pages and the two server routes (section 9)
    server/             Server-only code: runtime, library, run manager, SSE, guard, views, uploads
    api/                createServerFn definitions: validate, then call ui/src/server
    shared/             Types and plain-language text used by both sides (events.ts, words.ts)
    components/         Small React components. No component library.
  e2e/                  Browser tests (*.e2e.ts) and their harness
```

Rules for builders:

- `ui/src/server/**` is imported only from `ui/src/api/**`, from server route handlers and from `ui/src/server.ts`; `ui/server.ts` and the browser tests reach it through the built bundle's exports (trap 11). Client components import `ui/src/api/**` and `ui/src/shared/**`. The acceptance check greps `dist/client` for server code.
- `ui/` may import from `src/app`, `src/core` (types, pricing), `src/store` and `src/engines/factory.ts`, `src/engines/engine.ts`. It does not import from `src/cli`.
- Relative imports with the `.ts` extension, as the rest of the repo. No path aliases.
- No `any`, no non-null assertions (Biome enforces both). Server-function inputs are zod schemas; handler and client types are inferred from them. Types that cross the wire come from `src/core` or `ui/src/shared`.

### `tsuzuki ui`

```
tsuzuki ui [--novels <dir>] [-C <novel folder>] [--port <n>] [--no-open]
```

1. Library folder: `--novels`, else the parent of `-C` when given, else the current folder if it has no `tsuzuki.json`, else its parent. So running `tsuzuki ui` inside a novel folder opens that novel; running it in the folder that holds several novels lists them.
2. Runs `bun --bun vite build` in `ui/`. Output is shown only on failure.
3. Spawns `bun run ui/server.ts` with `TSUZUKI_NOVELS`, `TSUZUKI_UI_PORT` (default 4777) and the inherited environment, so the keys the shell has are the keys the server has.
4. Waits for the server's own IPC message (`ServerSignal` in `ui/server.ts`), sent only after its listen succeeded, with the address it bound. Any other server answering on the port is never taken for it. When the port is taken the server says so instead, and `tsuzuki ui` stops with "Port 4777 is already in use, maybe by another Tsuzuki. Choose another with --port."
5. Prints `Tsuzuki is running at http://127.0.0.1:4777 (Ctrl-C to quit)` with that address and opens it with `open` unless `--no-open`.
6. Waits for the server and returns its exit code.

Builders use `bun run ui:dev` (the Vite dev server on the same port) instead.

## 4. Sharing the code: `src/app/`

Today each CLI command mixes three things: parsing flags, doing the work, printing. The UI needs the middle part. It moves to `src/app/`, the CLI commands shrink to parse, call, print, and their output does not change. **The existing unit and e2e tests must pass without edits; they are the proof the move changed nothing.**

| File | Holds | Comes from |
|---|---|---|
| `src/app/engines.ts` | `workspaceEngines(engines, workspace)` (clearance gate plus fake-folder guard), `requireEngine(engines, choice, block)`, `ENGINE_SETUP`, `engineReport(engines)` | `src/cli/context.ts`, `status.ts`. They take an `EngineProvider` instead of a `CliContext`. |
| `src/app/drive.ts` | `driveStep(build, options)`: records the run, wraps the provider (gate, cache meter, budget guard), creates the controller, handles the clearance pause, `finish`, EPUB rebuilds and `endRun` | The body of `runStep` in `src/cli/run-step.ts`, minus the status line and keys |
| `src/app/runs.ts` | `prepareRun(workspace, engines, request)` for learn, prepass, translate and eval; `planTranslate` (the dry-run numbers and first prompt) | The `run` bodies of those four commands |
| `src/app/novel.ts` | `createNovel`, `importSides`, `alignNovel` | `init.ts`, `import.ts`, `align.ts` |
| `src/app/export.ts` | `exportBook`, `exportNovel` (with the remembered `withHuman` choice) | `export.ts` |
| `src/app/status.ts` | `statusReport(workspace, engines)` and the `StatusReport` type | `status.ts` |
| `src/store/workspace.ts` | adds `lockStatus(dir)`: who holds `tsuzuki.lock` and whether that process is alive | new, next to the private `readLock` |

### `driveStep`

```ts
export type DriveOptions<J extends Job> = {
	workspace: Workspace;
	/** The bare provider. driveStep puts the clearance gate, the meter and the budget guard around it. */
	engines: EngineProvider;
	command: string;
	concurrency: number;
	rebuildEpub?: () => Promise<void>;
	/** True ends the run as `paused` (the CLI without a TTY). A clearance-changed pause always ends it. */
	endOnPause: (reason: PauseReason) => boolean;
	/** Called once, before the controller starts. Returns the detach function. */
	attach?: (controller: RunController, run: { runId: number; meter: () => RunMeter }) => () => void;
	/** Called after each job is saved or has failed its last attempt. */
	onJob?: (job: J, result: JobOutcome) => void;
	warn: (line: string) => void;
};
export type RunMeter = { cacheShare: number | null; hasEstimate: boolean };
export type JobOutcome =
	| { kind: "saved"; mark: JobResult["mark"]; costUsd: number; costIsEstimate: boolean }
	| { kind: "failed"; message: string };

export function driveStep<J extends Job>(
	build: (runId: number, engines: EngineProvider) => Step<J>,
	options: DriveOptions<J>,
): Promise<StepOutcome>;
```

The CLI's `runStep` becomes: `driveStep` with `attach` creating the status writer and key controls, and `endOnPause: () => !cli.isTty`. The UI passes `endOnPause: () => false` and an `attach` that keeps the controller for the pause, resume and stop buttons. Everything a safety rule depends on is inside `driveStep` and the step builders, so neither caller can skip it:

- the provider handed to a step is always `workspaceEngines(...)`, so the clearance gate sees every request;
- the budget guard and the controller's reserve rule are the existing ones;
- the clearance generation is read where the step is built, and a run whose jobs raised it ends `paused` for `clearance-changed` without running `finish`; it is compared again after `finish`, so a `finish` that raised it never ends the run `finished`;
- a credit, spend-limit or auth error in `finish` pauses the run like one in a job, and resume runs `finish` again;
- `finish` runs inside the controller, so its paid calls stay under Stop (abort), Pause (it completes), the budget (a call that does not fit pauses the run; resume runs `finish` again) and the live snapshots;
- a budget set on the controller handed to `attach` is saved to `tsuzuki.json`, under the run's lock, before the controller takes it;
- a fake-engine folder refuses a real engine before a run row is written.

### `prepareRun`

```ts
export type RunOverrides = {
	engine?: string; model?: string; effort?: string;
	budgetUsd?: number; concurrency?: number;
};
export type RunRequest =
	| { command: "learn"; holdout: number | null }
	| { command: "prepass"; range: ChapterRange | null }
	| { command: "translate"; range: ChapterRange | null; limit: number | null;
	    retryFlagged: boolean; retryRefused: boolean;
	    onlyFlagged?: boolean; // only flagged chapters, none untranslated (the UI's Redo); the CLI never sets it
	    confirmed?: string;    // the plan revision the dialog showed; the UI always sends it
	    run: RunOverrides }
	| { command: "eval"; judge: boolean; confirmed?: string; run: RunOverrides }
	| { command: "align"; overrides: AlignOverride[]; reset: boolean;
	    confirmed?: string }; // the `planAlign` revision; the CLI's `align --verify` sends none

export type RunHooks = Pick<DriveOptions<Job>, "endOnPause" | "attach" | "onJob" | "warn">;
export type RunReport = { outcome: StepOutcome; lines: string[] };
export type PreparedRun = {
	command: RunRequest["command"];
	choice: ModelChoice;
	concurrency: number;
	run(hooks: RunHooks): Promise<RunReport>;
};

/** Checks the command's preconditions (throws the same plain sentences as today) and saves a new budget. */
export function prepareRun(workspace: Workspace, engines: EngineProvider, request: RunRequest): PreparedRun;
```

`lines` are the sentences a command prints after its outcome today (report path, glossary size, "the glossary was rebuilt because ...", pairs left out). The CLI prints them; the UI shows them in the run's end card. The caller holds the novel's lock around `prepareRun` and `run`. When the request carries `confirmed`, `prepareRun` plans the run again under that lock and throws `PlanChanged` unless the plan's `revision` (the sha256 of the plan and the generation) is the confirmed one, so a run never starts on numbers or a prompt the owner did not see.

## 5. The run manager

`ui/src/server/runs.ts`. One instance per server process, kept on `globalThis` (trap 5).

```ts
export type Control =
	| { action: "pause" } | { action: "resume" } | { action: "stop" }
	| { action: "budget"; budgetUsd: number | null }
	| { action: "concurrency"; concurrency: number };
/** The activity a press belongs to, as the panel showed it. */
export type ControlTarget = { kind: "run"; runId: number } | { kind: "task"; startedAt: number };

export type RunManager = {
	/** What is happening in this novel right now, or null. */
	activity(novel: string): Activity | null;
	/** Resolves once the run is recorded and dispatching. Rejects with a plain sentence otherwise. */
	start(novel: string, request: RunRequest): Promise<void>;
	/** Refused unless `target` (the run id, or a task's start time) is what is going now. */
	control(novel: string, target: ControlTarget, control: Control): void;
	/** A locked operation without a controller: import, align, export choice, settings, glossary. */
	task<T>(novel: string, command: TaskCommand,
		fn: (workspace: Workspace, signal: AbortSignal) => Promise<T>): Promise<T>;
	/** Delivers `hello` at once, then every event for the novel. Returns unsubscribe. */
	subscribe(novel: string, listener: (event: NovelEvent) => void): () => void;
	/** "drain" pauses every run and resolves when nothing is in flight; "abort" stops them. */
	shutdown(mode: "drain" | "abort"): Promise<void>;
};

export function createRunManager(deps: {
	novelDir: (novel: string) => string;
	engines: () => EngineProvider;
}): RunManager;
```

### Starting

`start(novel, request)`:

1. Rejects when the novel already has an activity in this process: "A translate run is already going for this novel."
2. `openWorkspace(dir, { exclusive: "<command> from the web UI" })`. This takes `tsuzuki.lock` with the server's pid. If the CLI holds it, the store's own sentence comes back unchanged: "Another tsuzuki command (translate, started 09:10) is using this novel. Wait for it, or stop it first."
3. `prepareRun(workspace, deps.engines(), request)`. A failed precondition closes the workspace (releasing the lock) and rejects with its sentence.
4. `prepared.run(hooks)`, not awaited. `hooks.attach` stores the controller and run id, subscribes to snapshots and marks the activity live; `start` resolves then. An error before `attach` rejects `start`.
5. When the run settles, in a `finally`: detach, `workspace.close()` (lock released), remember the `RunEnd` as the novel's last end, emit `end`.

`deps.engines()` is called per start, so an `ant auth login` done while the server is up is picked up by the next run. A changed environment variable needs a restart, and the settings page says so.

### Pause, stop, resume

| Button | Call | What the owner sees |
|---|---|---|
| Pause | `controller.pause()` | "Pausing: 3 chapters are finishing", then "Paused". Chapters in flight are saved. The lock stays held. |
| Resume | `controller.resume()` | Running again, same run. |
| Stop | `controller.stop()`; the UI asks for a confirmation when chapters are in flight | "Stopped. 2 chapters were cut off; the provider may still bill them." The run ends and the lock is released. |
| Run again | `start` with the same request | A new run. Finished chapters are skipped, because the job list is rebuilt from the database. This is also how a run continues after a stop, a crash, a server restart or a clearance pause. |
| Budget | `controller.setBudget(n)` | Saved to `tsuzuki.json` before the press is acknowledged, then takes effect at once (as with the `b` key); the snapshot carrying it makes open pages reload their data. With no run going, the settings page saves it directly. |
| Chapters at once | `controller.setConcurrency(n)` | Takes effect at once, for this run. |

Every press carries what the panel showed: `{ kind: "run", runId }`, or `{ kind: "task", startedAt }` for a task's Stop. A press for anything else (a stale tab, a run that has since ended) is refused with "That run is over. The panel now shows what is going on in this novel." and changes nothing.

Learn's style and voices calls and the eval judge run inside the controller after the last chapter: the run stays `running` and Stop stays visible until they settle, the panel says "Finishing" meanwhile (`isFinishing` in `words.ts`: every job settled, the run not ended) and Stop asks first, as with chapters in flight, Stop aborts them, Pause lets them complete, and a budget reached among them pauses the run with Resume and Stop.

Pauses the controller raises itself (budget reached, credit exhausted, spend limit, auth, a failure streak) keep the run paused in the process, with the reason in plain words and Resume and Stop buttons. A `clearance-changed` pause ends the run inside `driveStep`, as on the CLI, because only `learn` and `prepass` can fix it and they need the lock (section 10).

### The lock, the CLI and crashes

- **The CLI holds the lock.** Starting anything in the UI fails with the sentence above. The novel's pages stay readable (reads take no lock; SQLite is in WAL mode). Each read reply is assembled inside one `store.snapshot` (one SQLite read transaction, in `readNovel` and in each view that puts clearance state next to text, a title or a count), so a command that blocks or reimports a chapter between two of its reads cannot pair one state with another's title. The learned files are read before that snapshot (`withLearnedRead`), never inside it: their stamp check reads the database before and after the files, and inside a snapshot both reads would see the frozen stamp while the files are live, so a learn save in progress could pass as current (U55). `lockStatus` shows a banner, "A terminal command (translate, started 09:10) is using this novel". While the tab is visible, and when it becomes visible, the novel's layout asks every 3 seconds for the lock and the novel's revision (`getRevision`: `novelRevision` is built from `lstat` of the database, its WAL, `tsuzuki.json`, the learned files and the lock, and opens no database) and reloads the page's data when the revision changed or the lock was taken or released (`lock.alive`). So a command that starts, saves chapters or ends shows, including one that takes and releases the lock between two polls. Live progress of a CLI run is not streamed.
- **The UI holds the lock.** A CLI command fails with "Another tsuzuki command (translate from the web UI, started 09:10) is using this novel." A run paused in the UI still holds it, as a run paused on a terminal does.
- **The browser closes.** Nothing changes. Runs belong to the server. Reopening the page shows the run where it is.
- **Ctrl-C on `tsuzuki ui`.** Once: every run drains (pause), workspaces close, the server exits. Twice: every run is stopped (abort), then exit. The same meaning as on the CLI. A run still starting (the pair check's withdrawal, before its controller attaches) is stopped as it attaches, before any call (U76). A button press can only name a run the panel has shown, and a starting run has not been shown, so a press that names a run while another starts is refused (U77). The manager registers these handlers itself, so they work in dev and production.
- **The server process dies.** The lock file names a dead pid, and the next command (UI or CLI) replaces it; that is existing behaviour. The database has no "running" state: saved chapters stay, the rest are pending. The run's row has no outcome and shows as "did not finish". Calls that were in flight may still be billed and are not in the ledger; the pipeline page says so next to that run. The owner clicks Run again.
- **Two novels at once.** Allowed. Each has its own lock, budget and stream.

### Tasks

Import, align, saving settings, saving the export choice and a glossary edit are short locked operations with no controller. `task` takes the lock, emits `hello`-visible activity `{ kind: "task" }`, runs `fn`, closes the workspace and emits `end`. The align task only pairs, which is free; the paid check of weak pairs (`align --verify`) is an `align` run (`prepareRun`), so the run panel shows its spend live with Pause, Stop, the budget and concurrency, like every other run. Build is an `export` task too: it calls `exportNovel` under the novel's lock, as `tsuzuki export` does, so no build can publish an EPUB that a command withdrew meanwhile. While a run, another task or a terminal command holds the novel, Build is off and the Export page says why in one sentence (a translate run rebuilds the EPUB itself as it goes); the press is not queued. A build that still meets a held lock is refused with the holder's sentence. Each build writes its manifest and then renames its file, and a file that does not hash to its manifest is invalid (ADR 0002), so a crash between the two can at worst leave a file the Export page asks to build again.

## 6. Live updates

One stream per novel: `GET /api/novels/$novel/events`, a server route returning `text/event-stream`. Each message is `event: <type>` and `data: <JSON>`; a comment line `: ping` goes out every 5 seconds.

```ts
// ui/src/shared/events.ts
export type Activity =
	| { kind: "run"; runId: number; command: RunRequest["command"]; choice: ModelChoice;
	    snapshot: RunSnapshot; cacheShare: number | null; hasEstimate: boolean }
	| { kind: "task"; command: TaskCommand; startedAt: number };

export type RunEnd = { command: string; runId: number | null; at: number } & (
	| { outcome: "finished" | "stopped"; snapshot: RunSnapshot; failures: JobFailure[]; lines: string[] }
	| { outcome: "paused"; reason: PauseReason; snapshot: RunSnapshot; failures: JobFailure[]; lines: string[] }
	| { outcome: "done" }                       // a task finished
	| { outcome: "error"; message: string }
);

export type NovelEvent =
	| { type: "hello"; serverId: string; activity: Activity | null; last: RunEnd | null }
	| { type: "snapshot"; activity: Activity }
	| { type: "job"; runId: number; label: string; rawIndex: number | null; result: JobOutcome } // carries costIsEstimate
	| { type: "notice"; level: "info" | "warn"; text: string }
	| { type: "end"; end: RunEnd };
```

| Event | When | Carries |
|---|---|---|
| `hello` | First message of every connection | The whole current state. `serverId` is random per server start: a new one after a reconnect means the server restarted. |
| `snapshot` | The controller published a snapshot. At most one per 250 ms; a change of `state.kind` is sent at once | Progress, spend against the budget, cost per chapter, projected total, counts, the pause reason (inside `snapshot.state`), cache share, the `~` flag |
| `job` | A chapter was saved or failed its last attempt | The live feed: "ch 412 flagged", "ch 413 blocked", "ch 414 failed: ..." |
| `notice` | A step said something mid-run | "37 chapters have no current prepass notes and were skipped", "Could not rebuild the EPUB: ..." |
| `end` | The run or task settled | How it ended. A clearance pause arrives here as `outcome: "paused"` with `reason.error === "clearance-changed"`. |

The client keeps the activity and the last 50 `job` and `notice` events in a React context owned by the novel layout (`useNovelEvents`). Page data comes from route loaders; the client calls `router.invalidate()` on `end`, at most once a second on `job`, and on a `hello` with a new `serverId`. There is no client-side cache library.

`EventSource` reconnects by itself. Because `hello` is complete, no event ids or replay are needed; a job event missed during a gap is recovered by the loader refresh.

## 7. Security

The server can spend money and read novels, so it treats every request as hostile until checked.

1. **Loopback only.** `Bun.serve({ hostname: "127.0.0.1" })`; the Vite dev server has `host: "127.0.0.1"` and `strictPort`. Nothing listens on the LAN.
2. **The guard** (`ui/src/server/guard.ts`, a pure function; installed as the first request middleware in `ui/src/start.ts`, so it covers pages, server functions and server routes, in dev and production). It answers 403 unless:
   - `Host` is exactly `127.0.0.1:<port>` or `localhost:<port>`. This is the DNS-rebinding defence: a hostile page that rebinds its own name to 127.0.0.1 still sends its own name as `Host`.
   - `Origin`, when present, equals `http://<Host>`.
   - `Sec-Fetch-Site` is never `cross-site`, for any method. Another site cannot read a GET's answer anyway (no CORS), but it cannot even fetch a page, the event stream or the EPUB. A bookmark or the address bar sends `none`, which passes.
   - For any method other than GET and HEAD, `Origin` is present (browsers always send it on POST), and `Sec-Fetch-Site`, when present, is `same-origin`.
3. **CSRF middleware** from the framework for server functions, after the guard (trap 10).
4. **GET never changes anything.** Every start, control, upload, save and export is a POST. The two GET server routes are the event stream and the EPUB download. A read opens the database without the lock and never creates or upgrades it: a novel an older Tsuzuki last used answers every page with a 404 and the sentence "This novel was last used by an older Tsuzuki. Run "tsuzuki export" in its folder once to upgrade it; that spends nothing.", and its library card shows the same sentence.
5. **No CORS headers**, ever, so another origin cannot read a response even if it could send a request.
6. **No path comes from the browser.**
   - A novel is named by its folder name inside the library. `novelDir(id)` accepts one path segment matching `^[\p{L}\p{N}][\p{L}\p{N} ._-]*$`, joins it to the library root, and checks the result is a direct child holding a `tsuzuki.json`.
   - Links are followed only into the novel. A novel folder that is a symbolic link is neither listed nor opened, and `novelDir` refuses a novel with a link at any entry Tsuzuki keeps (`tsuzuki.json`, `tsuzuki.db` and its `-wal`/`-shm`, `tsuzuki.lock`, `imports/`, `imports/raw/`, `imports/human/`, `learned/`, `out/`, `out/chapters/`, `eval/`). Every file Tsuzuki keeps in a novel is read through `readInside` (`src/core/fs.ts`): it resolves the path with `realpath`, refuses it unless it stays inside the novel folder, and reads the resolved path. The shared loaders use it (`loadLearned` for all five learned files, the published eval report, the EPUB bytes, the glossary edit), so the pages and the paid prompts get the same check. Before an upload is written, `staysInside` (same file) checks the nearest existing folder above it.
   - Import is an upload (section 8). File names are reduced to their base name; only `.epub`, `.txt`, `.md`, `.html`, `.htm` are kept; the server writes only under `<novel>/imports/<side>/`.
   - The EPUB download serves the bytes `epubState` read and hashed for `workspace.paths.epub`, a path the server derives from the config, and only while the file is valid (409 with a sentence otherwise; section 9, "Export"). An eval report is named by its run id, an integer.
   - No endpoint lists or reads a folder outside the library.
7. **Novel text is rendered as text.** Raw chapters, fan translations and model output are untrusted. They go through React as text nodes or through a markdown renderer that drops raw HTML. `dangerouslySetInnerHTML` is not used anywhere.
8. **Exact dependency versions** and a committed lockfile (section 2).
9. **No framing.** Every response carries `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` (`denyFraming` in `guard.ts`), set by `ui/server.ts` in production and by the guard middleware in `start.ts` in dev, so another site cannot overlay the app and steer the owner's clicks.

### Keys

`createEngine` (`src/engines/factory.ts`) already finds credentials: `ANTHROPIC_API_KEY` or an `ant auth login` profile for Claude, `OPENAI_API_KEY` for OpenAI. The UI server calls it in its own process and sends the browser only `{ id, available, reason }` plus the setup sentence from `ENGINE_SETUP`. No server function accepts a key, no response contains one, and nothing is written to `localStorage`, cookies or `tsuzuki.json`. To change a key the owner sets it in the terminal and restarts `tsuzuki ui`.

`TSUZUKI_ENGINE=fake tsuzuki ui` works as on the CLI. Every page then shows a banner: "Fake engine: made-up text at $0. Use a throwaway novel folder."

### Not done, on purpose

There is no login and no per-launch token. The Host and Origin checks stop every browser-borne attack. What they do not stop is another program already running as the owner, which could just as well run `tsuzuki translate` or read the key from the environment, and another user logged in to the same Mac. On a personal Mac that is an accepted risk. If the machine is ever shared, add a token cookie set by a link `tsuzuki ui` prints; the guard is the one place it would go.

## 8. Import by upload

A browser cannot give a server an absolute path, and letting the page type one would mean the server reads whatever path a request names. So files are uploaded, on localhost, into the novel folder:

1. The import page has two drop zones, Raw and Fan translation. Each takes one `.epub`, or many `.txt`/`.md`/`.html` files, or a folder (`<input webkitdirectory>`).
2. `POST /api/novels/$novel/import` (multipart, a server route; fields `raw` and `human`, and `minChars`). Inside `manager.task(novel, "import", ...)`:
   - write each side's files into `<novel>/imports/<side>/`, each atomically and recorded as a managed `upload` (ARCHITECTURE section 3), then delete the files an earlier upload of that side recorded and this one did not write again. A file Tsuzuki did not record there is never written over or deleted: the upload is refused, naming it, when it has an uploaded file's name or is a chapter file the importer would read with the upload;
   - call `importSides` (the CLI's import) with `<novel>/imports/<side>/book.epub` or the folder;
   - return per side: chapter count, the numbers of the first and last chapter, and the skipped items with reasons. The reply holds no title. The page looks the two titles up through `releasedChapter` (`getImportTitles`), again whenever the novel's revision moves, and shows only an answer for the current revision; a title that may not be shown (blocked, its pair not checked yet, or withdrawn since) is named by its chapter number.
3. Limits: 500 MB per request (`maxRequestBodySize`), 20,000 files, duplicate base names rejected with a sentence naming them.

The novel folder then holds its own sources, which also makes a later reimport of the same files a no-op by hash, as today. The CLI's `import --raw <path>` is unchanged and still reads any path. Reimport consequences (alignment cleared, generation raised) are the store's and are shown by the pipeline page afterwards.

## 9. Pages

Routes (files under `ui/src/routes/`):

| Path | Page |
|---|---|
| `/` | Library: novels and "New novel" |
| `/n/$novel` | Layout: side navigation, banners, the live run panel, the event stream |
| `/n/$novel/` | Pipeline |
| `/n/$novel/import` | Import |
| `/n/$novel/align` | Alignment |
| `/n/$novel/chapters` | Chapter table |
| `/n/$novel/chapters/$index` | Reader |
| `/n/$novel/glossary` | Glossary, style guide, voices, examples |
| `/n/$novel/eval` | Eval reports |
| `/n/$novel/export` | Export |
| `/n/$novel/settings` | Models, budget, providers |
| `/api/novels/$novel/events` | SSE (server route) |
| `/api/novels/$novel/import` | Upload (server route) |
| `/api/novels/$novel/epub` | EPUB download (server route) |

Read models live in `ui/src/server/views.ts` and are plain functions of an open workspace, so they are unit-tested without a browser.

### Library

```
Tsuzuki                                                    [ + New novel ]
Novels in ~/novels
┌───────────────────────────────────────────┐ ┌──────────────────────────────────────────┐
│ Lord of the Mysteries            zh       │ │ Omniscient Reader               ko       │
│ 1,180 raw · 411 fan-translated            │ │ 551 raw · 120 fan-translated             │
│ ████████░░░░░░░░  302 of 769 translated   │ │ Not started: import the fan translation  │
│ $14.82 of $60.00   ● translating now      │ │ $0.00   no budget                        │
└───────────────────────────────────────────┘ └──────────────────────────────────────────┘

New novel
  Title        [ My Novel                 ]     Folder name  [ my-novel        ]
  Author       [                          ]     Language     (•) Chinese ( ) Korean ( ) Japanese
  Translate with  (•) Claude, OpenAI as backup for refusals   ( ) OpenAI, Claude as backup
                                                              [ Create and go to import ]
```

A folder whose `tsuzuki.json` is invalid shows as a card with the parse error instead of being hidden. "Translated" counts released `done` and `flagged` rows only, so after a raise the bar drops until translate restamps or redoes them.

### Novel layout and live run panel

```
┌ Lord of the Mysteries ─────────────────────────────────────────────────────────────────┐
│ Pipeline   │ ┌ translate ─────────────────────────────────────────── running ────────┐ │
│ Import     │ │ ch 412 / 1,180  ████████░░░░░░░░░░░░ 35%         4 chapters in flight  │ │
│ Alignment  │ │ claude-api · claude-sonnet-5-5 · medium                    cache 91%   │ │
│ Chapters   │ │ spent $14.82 of $60.00 · $0.036 per chapter · est. total $42.40        │ │
│ Glossary   │ │ flagged 3 · refused 0 · blocked 0 · failed 1                           │ │
│ Eval       │ │ [ Pause ]  [ Stop ]   Budget [ 60.00 ] [Set]   At once [-] 4 [+]       │ │
│ Export     │ │ ─ latest ─────────────────────────────────────────────────────────────│ │
│ Settings   │ │ ch 411 done $0.034 · ch 410 flagged (2 problems) · ch 409 done $0.036  │ │
│            │ └────────────────────────────────────────────────────────────────────────┘ │
│            │  (the page for the selected item renders below the panel)                  │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

The panel is the CLI's status block with buttons for the keys. It is present on every page of the novel while there is an activity, and for a finished run until dismissed (the end card). A `~` before a dollar amount means part of the spend is an estimate, as on the CLI. Paused states replace the button row:

```
│ Paused: the budget is reached ($60.00). Raise it to continue.                          │
│ Budget [ 80.00 ] [ Set and resume ]   [ Stop ]                                         │
```

```
│ Paused: the provider says the account is out of credit (credit balance is too low).    │
│ Top up, then resume. If it pauses again, stop and start the run again.                 │
│ [ Resume ]  [ Stop ]                                                                   │
```

### Pipeline

```
Pipeline                                                       Spent $14.82 of $60.00

 1 Import      ✓ 1,180 raw chapters · 411 fan-translated chapters          [ Import again ]
 2 Align       ✓ 409 pairs · 6 low-confidence · starts at raw 412          [ Review ]
 3 Learn       ✓ current · glossary 1,204 entries · 8 pairs held out       [ Learn again ]
 4 Prepass     ✓ 777 of 777 chapters have notes · 2 blocked                [ Run again ]
 5 Eval        ✓ 1 report · $0.036 per chapter · projected $27.60          [ Open ] [ Run again ]
 6 Translate   ▶ 302 done · 3 flagged · 0 refused · 2 blocked · 462 pending
               Next: translate the remaining 462 chapters.                 [ Translate… ]
 7 Export      ✓ lord-of-the-mysteries.epub · 307 chapters · 2 min ago     [ Export ]

Last run: translate #14, stopped at 09:41. 2 chapters were cut off and may still be billed.
```

Each step is `done`, `next` (exactly one), `waiting` (an earlier step is missing) or `out of date`. The rules, in `pipelineView`:

| Step | Done when | Otherwise |
|---|---|---|
| Import | Both sides have chapters | "Import the raw novel" / "Import the fan translation" |
| Align | The alignment has groups | Needs both sides. A reimport clears it, so it becomes `next` again. |
| Learn | `learned/` exists and is stamped at the current generation | `out of date` with the store's reason, or never run |
| Prepass | Every raw chapter from the prepass start has notes that are current or blocking | "N chapters need notes" |
| Eval | An eval report exists. Optional: it never blocks Translate, but is `next` before the first translate run. | |
| Translate | No pending chapter after the fan translation. Flagged or refused chapters left in the range (`needsAttention`) then show as "Done, N chapters need attention." with a link to the chapter table filtered to them (Flagged, else Refused), and the heading's "Every step is done" says the same instead. | Counts by state |
| Export | The EPUB is valid and up to date (`epubState`): its bytes match its manifest, every item in it is still released, and a build now would hold the same items | |

Buttons for paid steps open a confirmation with what is known beforehand:

```
Translate                                                                      ×
  Chapters   from [ 412 ] to [ 1180 ]     at most [      ] chapters
  [ ] Also redo the 3 chapters the checks flagged
  [ ] Send the 0 refused chapters once more to a provider that has not refused them
  Model      [ claude-sonnet-5-5 ▾ ]  effort [ medium ▾ ]      Chapters at once [ 4 ]
  Budget     [ 60.00 ]   (cap on this novel's total spend; $14.82 spent so far)

  Sends 462 chapters · estimated $16.60 · a rough estimate until the first chapters finish
  ⚠ 37 chapters have no current notes and will be skipped. Run the prepass first.
  ▸ Show the prompt for the first chapter
                                                        [ Cancel ]  [ Start translating ]
```

The numbers come from `planTranslate` (the CLI's `--dry-run`), which takes no lock and makes no call. The start button opens only once the plan for the fields as they are now has arrived; while it loads, or when planning fails, it stays disabled. The plan is fetched again when the novel's revision changes, and Start sends the plan's `revision`; if the plan changed between the dialog and the lock, the run does not start and the dialog shows the new numbers. After a clearance change the plan also says how many translated chapters are kept as they are (restamped, free) and how many are translated again. For an eval with the judge ticked, the plan also counts the judge calls (`planJudge`: one per held-out group that would be sent and has no saved verdict; it says apart "no group can be scored yet" and "all already scored") and shows their estimate on its own line, so the dialog never says "nothing is sent" while the judge would be paid. The plan counts the chapters the run sends apart from those it records as blocked at no cost (their content check blocks them, so no call is made), and states the budget the run starts under: the one typed in the dialog, else the novel's. The budget is part of the plan's revision, so typing one plans again. With no budget the dialog says "No budget: this run can spend without a cap." Prepass has no advance estimate (building its job list writes to the store), so its dialog shows the model, the budget and the spend so far. Learn's dialog plans with `planLearn` (no lock, no write, no call) for the holdout typed, and lists each model it calls with what it does, its calls at most and their estimate, then the total: the cheap model for the checks and each pair, the translate model for the style guide and the voices. When the holdout typed would move the recorded split and translated chapters would be set aside, one sentence before Start gives their number and the estimated cost of translating them again (ADR 0002). Start opens once the plan for the holdout typed has arrived. The learn dialog also asks for the holdout, "Chapters kept back to test quality": it starts at the novel's setting lowered to leave at least one aligned pair to learn from, and refuses a number that would leave none.

### Import

```
Import
  Raw novel                                   Fan translation
  ┌──────────────────────────────────┐        ┌──────────────────────────────────┐
  │  Drop an .epub, or .txt/.md/.html │        │  Drop an .epub, or .txt/.md/.html │
  │  files, or  [ choose a folder ]   │        │  files, or  [ choose a folder ]   │
  │  raw.epub · 8.2 MB                │        │  118 files · 3.1 MB               │
  └──────────────────────────────────┘        └──────────────────────────────────┘
  Skip EPUB items shorter than [ 200 ] characters                    [ Import ]

  Now imported: 1,180 raw chapters (第1章 … 第1180章) · 411 fan-translated (Chapter 1 … Chapter 411)
  Skipped last time: cover.xhtml (under 200 characters), nav.xhtml (navigation)

  Importing a side replaces it. If chapters change, the pairing is cleared and what was
  learned must be rebuilt; the Pipeline page will say so. Your original files are only read.
```

### Alignment

```
Alignment          409 pairs · translation starts at raw chapter 412
  [ Show: low-confidence (6) ▾ ]      [ Check weak pairs with the cheap model… ]  [ Reset ]

  Raw        Fan translation   Confidence   How
  112        118–119           0.41         automatic      [ Fix ]
  113–114    120               0.52         automatic      [ Fix ]
  409        411               0.93         checked
  Fix:  raw [112]–[112]  =  fan translation [118]–[119]    [ Save ]
```

"Check weak pairs" is `align --verify` and costs money, so it confirms first: the dialog shows `planAlign`'s model, pair count, estimate and budget, and the start carries its revision, so a settings change after the dialog opened refuses the start rather than running another model or budget. It starts an `align` run: the run panel shows its spend live with Pause and Stop, and once the run ends the page says how many pairs it newly marked as checked. Saving a fix or a reset can raise the generation; the pipeline then shows Learn as out of date.

### Chapters

```
Chapters   [ All 1,180 ] [ Done 302 ] [ Flagged 3 ] [ Refused 0 ] [ Blocked 2 ] [ Pending 462 ]
           [ Fan-translated 411 ]                                  Search [            ]

   #    Title                    State        Cost     Model                Notes
  411   Chapter 411: The Tide    fan          –        –
  412   第412章 …                done         $0.034   claude-sonnet-5-5
  413   第413章 …                flagged      $0.036   claude-sonnet-5-5    2 problems
  414   第414章 …                blocked      –        –                    never sent
  415   第415章 …                pending      –        –                    needs notes

  With the 3 flagged selected:  [ Redo flagged chapters… ]
```

"Redo flagged chapters" starts `translate` with `onlyFlagged` over the flagged chapters' span, so untranslated chapters between them are not sent; `--retry-flagged` on the CLI keeps its meaning. One loader returns every row (a few thousand small objects); filtering is in the browser and the filter is a search param, so it survives reload and can be linked. A chapter is shown as `blocked` as soon as its content check says so, before translate has recorded anything, so the owner sees it early. A translated chapter whose row is stale (built before the clearance last changed) shows as "set aside" and counts as pending. A refused row has no text and is not sent again without `retryRefused`, so it stays refused after a raise, as in `tsuzuki status`.

### Reader

```
◀ 412   Chapter 413                                   flagged · claude-sonnet-5-5 · $0.036   414 ▶
 The checks found 2 problems:
  • 王明 should be rendered as "Wang Ming" but was not
  • untranslated text left in the output: 青云
                                                          [ Redo this chapter… ]
┌ Raw (zh) ──────────────────┬ Machine ────────────────────┬ Fan translation ───────────────┐
│ 第413章                     │ Chapter 413                 │ (none: the fan translation     │
│ 王明独自走进青云宗的大门…    │ Ming walked alone through…  │  stops at chapter 411)         │
└────────────────────────────┴─────────────────────────────┴────────────────────────────────┘
```

Columns scroll together. The raw column carries `lang` (zh, ko or ja) so the right glyphs are used. All text comes through the release reads (ADR 0002). The machine column shows `releasedTranslation`; a stale row shows a sentence instead of its text. For a chapter inside an aligned pair the third column shows the pair's fan-translated chapters when each is released (`releasedChapter`), which needs clean notes on every raw chapter of the pair; otherwise the column is replaced by a sentence saying why (a chapter of the pair is blocked, or not checked yet). For a held-out chapter a switch shows the eval translation instead of none, and the pager and the tabs keep `purpose` and `run`. Columns with nothing to show collapse.

### Glossary

```
Glossary   [ Glossary 1,204 ] [ Style guide ] [ Voices 12 ] [ Examples 3 ]
  Search [ 王      ]   Kind [ all ▾ ]   [ locked 310 ] [ provisional 894 ]   From [ all ▾ ]

  Source   Rendering    Kind        Status        From      Seen in   Also accepted
  王明     Wang Ming    character   locked        fan TL    402       Ming
  小明     → 王明       alias
  青云宗   Azure Cloud  org         provisional   prepass   12        –
```

"Add a term…" and an Edit button on each row open a form for one entry (package P16): rendering, status, also-accepted renderings, other source forms, kind, gender, note and "allow short". Saving writes `learned/glossary.json` as a `glossary` task under the novel's lock, so it is refused during a run, and always sets `origin: "manual"`, which is the only kind of hand edit that survives a rebuild (ADR 0001). Only a `manual` entry can be deleted. It writes the glossary file only and never touches the bundle's stamp, so it cannot make a stale bundle look current. While the bundle is stale, `releasedLearned` (which `learnedView` and the edit both use) returns only the `manual` entries and withholds the style guide, voices and examples, since they may quote a chapter blocked since; the banner says so. Manual entries stay editable then, but saving a learned entry is refused under the lock, because it would carry the stale entry's fields through the next learn, and an edit that clashes with a hidden entry is refused with a sentence that names nothing from it. A glossary file that does not parse or check while the bundle is stale is refused the same way, with one sentence that quotes nothing from the file. The page keeps only the open dialog's source and the entry's version as opened (`entryVersion`, a hash of every field, sent with each entry by `learnedView`), looks the entry up in the released list on every render, and closes the dialog, draft and all, when a revision reload no longer lists it. The dialog is keyed by source and version, so an entry Learn rebuilt while the dialog was open gets a fresh draft of the new fields, with a line saying it changed. Save sends the version, and a save whose entry has another version on disk is refused with that sentence, so an old draft is never saved as `manual` over a rebuilt entry (U56). A term can be added only once learn has run. The note stays with the owner; prompts carry the term, its rendering, kind and gender.

### Eval

```
Eval     Run #9 · claude-sonnet-5-5 · medium · 8 chapters · $0.29        [ Run eval… ]
         Run #7 · gpt-6.2-sol · medium · 8 chapters · $0.31
  ─ report for run #9 ───────────────────────────────────────────────────────────────
  Cost per chapter $0.036 · per 1,000 source characters $0.011 · cache 88%
  Projected cost of the remaining 769 chapters: $27.60
  (the report's chapter table, findings and judge notes; its own cost section is left out)
  Read side by side:  [ 404 ] [ 405 ] [ 406 ] …
```

The report is the eval's published record, `eval/report-<runId>.json` (markdown, cost numbers with the estimate flag, chapters), read through `releasedEvalRun`; the page shows the numbers as data at the top and renders the markdown without its title and its own cost section, so each number appears once. The side-by-side links open the reader with that run's saved eval translation (`?purpose=eval&run=<id>`, after the block check). A report whose record is missing, older than the clearance generation, or a link out of the novel shows only its cost numbers and chapter statuses, no side-by-side links, and a banner with the reason: its findings and judge quotes may hold text of a chapter blocked since.

### Export

```
Export
  [x] Put the fan-translated chapters first      (remembered for later exports)
                                                               [ Build the EPUB ]
  lord-of-the-mysteries.epub · 4.1 MB · built 2 min ago
  718 chapters: 411 fan-translated, 302 translated, 3 flagged (included as they are),
  2 placeholders (blocked)
  ~/novels/lotm/out/lord-of-the-mysteries.epub   [ Copy path ]   [ Download ]

Markdown chapters
  302 chapter files, one Markdown file per chapter, in this folder on your Mac.
  [ Copy path ]  ~/novels/lotm/out/chapters
```

The Markdown section counts the chapter files (`NNNN.md`) in `out/chapters`, which every build and every translate run writes, and names the folder.

The counts are the ones the last build recorded in its manifest, including the "not translated yet" placeholders between translated chapters, not counts read from the database. A file that is not valid (`epubState`: no manifest, bytes from another build, or an item that is no longer released, such as a chapter blocked since or a stale translation) gets a line saying to build it again and no Download, and the download route refuses it. A blocked chapter is always a placeholder titled "Chapter N", whatever its translate row says, and a fan-translated chapter is included only when it is released.

### Settings

```
Settings
  Providers
    Claude   ready
    OpenAI   unavailable: OPENAI_API_KEY is not set.  Set OPENAI_API_KEY in the terminal,
             then restart `tsuzuki ui`. Without it, refused chapters are not retried.
  Models                    engine         model                  effort     thinking
    Translate               claude-api     claude-sonnet-5-5 ▾    medium ▾   adaptive ▾
    Cheap (notes, terms)    claude-api     claude-haiku-5-5  ▾    low ▾      off ▾
    Backup after a refusal  openai-api     gpt-6.2-sol       ▾    medium ▾   adaptive ▾   [ none ]
  Budget   [ 60.00 ] dollars for this novel in total   ( ) no cap
  Chapters at once [ 4 ]
  Spend so far: translate $12.10 · prepass $1.92 · learn $0.51 · eval $0.29
                                                                              [ Save ]
  Server: bun 1.4.0 · Tsuzuki 0.1.0 · prices checked 2026-12-03
```

Saving goes through `workspace.saveConfig` (the same validation as a hand edit) inside a task, so it fails with a plain sentence while a run is going; budget and concurrency during a run are changed in the run panel instead. Models are the keys of the price table, so a model without a price cannot be chosen.

## 10. Plain language for blocks and the clearance pause

All owner-facing sentences live in `ui/src/shared/words.ts`, one function per state, unit-tested. Nothing in a component builds such a sentence.

**A chapter blocked for minors** (table note "never sent"; reader, in place of all three columns):

> **Not translated.** The content check found sexual content involving minors in this chapter. Tsuzuki never sends such a chapter to any model, and no setting changes that. The EPUB has a one-line placeholder here so the chapter order stays right.

**A chapter whose content check was refused:**

> **Not translated.** The model refused to check this chapter, so Tsuzuki cannot tell whether it is safe to send. It is treated as blocked and is never sent.

No text of a blocked chapter is rendered in the reader, raw or otherwise. There is no button on a blocked chapter.

**A refused chapter** (not about minors):

> **Not translated.** claude-api declined this chapter. This is the provider's content policy, not a Tsuzuki rule. You can send it once to a provider that has not refused it yet. [ Send to openai-api… ]

The button is there only when such a provider is set up; it starts `translate` with `retryRefused` for that chapter. For a refused row saved before the clearance last changed, the reader names the providers that refused and leaves out what they said, since their words may quote the chapter.

**The clearance pause.** The state is read from the store, not from the event, so the card is there after a reload or a server restart too. It is open while something is still set aside: the bundle is stale, clean notes are older than the counter, a translated chapter's row is stale, or translation had begun before the counter was last raised and no translate run has started since (`clearanceRaisedAfterRun`). A raise before any translate run, such as a novel's first alignment, opens no card. It does not depend on how the last run ended. On the pipeline page and in the run's end card:

```
┌ Translation is paused ────────────────────────────────────────────────────────────────┐
│ Raw chapter 212 was flagged for sexual content involving minors. It will not be sent   │
│ or translated.                                                                         │
│                                                                                        │
│ Tsuzuki had already learned names and notes from the book while that chapter counted   │
│ as clean. To be safe, everything learned before now is set aside and nothing built     │
│ from it is sent. Rebuilding replays saved answers, so it costs little or nothing.      │
│                                                                                        │
│   1  [ Rebuild what was learned ]      2  Refresh the chapter notes      3  Continue   │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

Step 2's button appears when step 1 is done, step 3's when step 2 is done; each is the ordinary Learn, Prepass or Translate start, and each also follows the pipeline's own prerequisites (`startBlock` in `ui/src/shared/pipeline-rules.ts`). After a changed reimport the pairing is cleared, so step 1 shows "Pair the chapters again", a link to the Alignment page, until it is redone. The first sentence is the store's `clearanceReason()` made into a sentence, so it also covers the other causes: "the alignment changed", "raw chapters were reimported with changed text", "the holdout changed", "this novel folder was last used by an older Tsuzuki".

**Flagged** is the ordinary QC state and says so: "Translated, but the automatic checks found 2 problems", followed by `describeFinding` for each.

## 11. Testing

No test uses a real key or the network. The seam is the same one the CLI tests use: the engine provider.

| Layer | Tool | What |
|---|---|---|
| `src/app/*` | `bun test` | `driveStep`: a user pause stays in the process when `endOnPause` is false and ends the run when true; a clearance pause always ends it; `onJob` fires per saved and failed job; `finish` budget and error paths. `prepareRun`: each precondition sentence; budget saved. The CLI's existing unit and e2e tests, unchanged. |
| Run manager | `bun test`, engines from `tests/e2e/helpers.ts` with `delayMs` | Start takes the lock and a second start is refused; start fails with the store's sentence when another pid holds the lock; pause drains and saves in-flight chapters; resume continues the same run; stop aborts and releases the lock; a rerun skips finished chapters; a budget pause, then `setBudget` and resume; a scripted refusal naming minors ends the run paused for `clearance-changed`, flags the chapter and leaves the bundle stale; `shutdown("drain")`; a fake-engine folder refuses a real engine. |
| SSE | `bun test` | `sseResponse` framing, heartbeat, unsubscribe on abort; `hello` first with the full state; snapshot throttling keeps state changes. |
| Guard | `bun test` | The table of Host, Origin, method and `Sec-Fetch-Site` cases. |
| Library, uploads, views, words, glossary edit | `bun test` | Folder-name validation (including `..`, `/`, a leading dot); upload names reduced to base names, bad extensions dropped, duplicates refused; `pipelineView` for each stage of a fixture novel; `chapterRows` states; every sentence in `words.ts`; a glossary edit sets `origin: "manual"` and leaves the stamp alone. |
| Browser | `playwright-core` 1.65.2 inside `bun test` (`ui/e2e/*.e2e.ts`) | Against the production build, started in the test process by `serve({ port: 0, novels: <temp>, engines: <fake> })`; the harness drives runs through the bundle's own `manager`, so the tests run the code `tsuzuki ui` runs. `engine-errors.e2e.ts` points the real Claude adapter at a loopback mock: a credit-balance 400 pauses the run after one request with the provider's message and Resume, and two 529 overloaded answers are retried in the gate and the chapter is saved. Flows in `ACCEPTANCE.md`: create, upload, align, learn, prepass, eval, translate with pause, resume and stop, the flagged and blocked views, the clearance card, export and download, a rejected cross-origin POST. |

Playwright's own runner is not used: `playwright-core` driven from `bun test` was the combination the spike ran, and it keeps one test runner in the repo. The browser is Chrome Headless Shell, installed once with `bunx playwright-core install chromium-headless-shell`.

React components have no unit tests. They hold no logic worth one: text comes from `words.ts`, data from `views.ts`, and the browser test covers the wiring.

### Scripts

```jsonc
// root package.json
"ui": "bun run src/cli/main.ts ui",
"ui:dev": "bun run --cwd ui dev",
"build:ui": "bun run --cwd ui build",
"typecheck": "tsc --noEmit && tsc --noEmit -p ui",
"check": "bun run lint && bun run build:ui && bun run typecheck && bun run test",
"check:e2e": "bun run build:ui && bun test ./ui/e2e/*.e2e.ts --timeout 120000"
```

`check` builds the UI before type-checking so `routeTree.gen.ts` exists and is fresh, and `bun test` picks up `ui/src/**/*.test.ts` with the rest. `check:e2e` is separate because it needs the browser download; every UI page package must pass it too.

## 12. Left out of the first version

- **A login or token** (section 7).
- **Live progress of a run started on the CLI.** The UI shows that the novel is busy and refreshes the tables.
- **Picking files by path, or a server-side folder browser.** Upload only.
- **Running the whole pipeline with one click, and automatic rebuild after a clearance pause.** Each paid step is started by the owner.
- **Editing the style guide, voices, examples or `tsuzuki.json` as text.** They stay files; the UI shows them. Glossary entries can be edited one at a time (section 9).
- **Comparing two translations of a chapter**, and browsing older translation rows.
- **Editing a translated chapter** in the browser.
- **A custom EPUB output path** (`export --epub`), and `import --min-chars` per side.
- **Charts** of spend over time. The numbers are shown as numbers.
- **Remote access, HTTPS, several users, a packaged desktop app, mobile layout.**
- **Desktop notifications** when a run ends.
- **Everything ARCHITECTURE section 13 already defers** (batch mode, the `claude-plan` engine, and so on).
