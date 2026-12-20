# QueryCast

QueryCast is a report builder: people connect data sources, place charts and controls on pages, and share the result.
It runs as one server binary that hosted and self-hosted deployments share.

We like simple systems and software that feels obvious. Don't keep complexity because it already exists, and don't add
machinery because it looks thorough. Find the real constraint, then build the smallest thing that makes the correct
behaviour unsurprising. Deleting is usually better than adding, and a test has to protect something real.

Measure twice, cut once, and don't build what isn't needed yet. Fight scope creep. Do what was asked, minimally and
realistically, and say what you left out.

The rest of this file helps you find your way around and change things safely. Outside "Ways to hurt yourself", treat
it as good defaults rather than hard rules: the developer's preferences in the task override anything here.

## What we never compromise on

1. **Editor quality over feature count.** A smaller feature that feels obvious beats a larger one with rough edges.
2. **Fast interaction on every data source.** Every query runs on the server; the browser gets results, never rows it
   doesn't show. Local sources (files and Google Sheets) are stored as data snapshots and answered by the server's
   DuckDB. Live sources query the data where it lives, behind a result cache and rate limits. A new data source picks
   one of the two kinds and inherits its guarantees. See [03_data-sources.md](docs/internals/03_data-sources.md).
3. **One server for hosted and self-hosted.** No code path in this repo exists only for one of them; configuration
   decides the difference. The hosted service's plans and billing live in a private layer that starts this server with
   `ServerExtensions` (`server/extensions.ts`); with none, nothing is limited. Never put plan names, prices or billing
   here. See [01_architecture.md](docs/internals/01_architecture.md).

## Terminology

**you** = the agent reading this file. **user** = a person building or viewing reports. Domain terms (report, widget,
data source, local and live source, data snapshot, workspace, share link and so on) are defined in
[00_glossary.md](docs/internals/00_glossary.md). Use its words in code, UI copy and docs.

## Ways to hurt yourself

1. **Checking one source type.** For what differs between local and live sources, check `isLiveSource()` from
   `src/document/types.ts`. Never check one source type such as `kind === "bigquery"`: that is only for one source's
   own setup UI and bindings.
   `querycast/no-source-kind-check` enforces this in `src/query`, `src/widgets` and `src/ui`.
2. **Trusting the report JSON on the server.** Anything that reaches a data source or a credential (sheet ids, table
   names, data snapshots, which widget a viewer may query) comes from server-side rows, never from report JSON a caller
   sent. An editor may send an unsaved chart, but not say which data it reads.
3. **Browser-only code in modules the server imports.** The server imports `src/document`, `src/query`,
   `src/persistence` and some `src/data` files (the list is in `.oxlintrc.json`). Keep React and UI modules out of them;
   `no-restricted-imports` enforces it.
   Browser-only code goes in `src/components`, `src/hooks`, `src/ui` or a `src/data` file the server doesn't import.
4. **A document change that is not one undo step, or not serialisable.** Every change to the report goes through the
   document store; runtime interaction state (active filters, drill paths) never does.
5. **A server query that only works on one database.** Every query and migration runs on SQLite and Postgres.
6. **Killing by pattern, or running against real data.** Never `pkill -f`, or `kill` a PID you found by matching a name
   or path: other checkouts may share the machine. Stop only processes you started. Always pass the
   server a scratch `--data-dir` outside the repo, never `./querycast-data` or anyone's real data.

## Hit every surface

Before calling a change done, walk this list and say which entries applied:

- **Both kinds of data source.** Filters, cross-filters, drill-down, comparison periods and controls work on local and
  live sources, or fail with a clear message on the one that can't.
- **Edit and view mode,** including a view link opened by someone with no account.
- **Auth modes:** `none` and `accounts` (passwords and each sign-in provider), and personal workspaces.
- **Narrow layouts.** Reports reflow on medium and narrow widths.
- **Docs.** Check whether the change makes [docs/](docs/README.md) inaccurate.

## Long-running and background actions

Every button, menu item or form submit that can start a long-running or background job must:

1. **Deduplicate repeat clicks** through the shared in-flight guard (`createInFlightGuard()` in `src/app/inFlight.ts` for
   action modules, `useAsyncAction()` in `src/hooks/useAsyncAction.ts` for React components).
2. **Show progress**: disable the trigger and show `<Spinner />` (`src/components/ui/Spinner.tsx`) with a progressive
   "…ing" label, or an equivalent indicator in compact icon buttons and menus.
3. **Show the outcome**: a concise confirmation or an in-place error once the job settles.

## Verifying

Setup and commands: [00_development.md](docs/operations/00_development.md). Test layout and conventions:
[07_testing.md](docs/internals/07_testing.md).

- Run only the checks for what you changed (`bunx vitest run <files>`, `bun test ./server/<path>`,
  `PW_SERVERS=<app|server|google> bunx playwright test --project=<same> <spec>`), plus `bun run typecheck` and
  `bun run lint`. Don't run the full suites unless asked: CI owns them.
- Proof of a fix is not automatically a permanent test. Commit a new test only when it clears the keep bar in
  [07_testing.md](docs/internals/07_testing.md#what-to-test); zero new tests is a normal outcome.
- For a purely visual change, before and after screenshots are the proof.
- Give user-visible changes one pass in the real app with the `test-querycast-app` skill, and fix anything rough
  before handing back.

## Pull requests

- Open PRs as drafts. Push once per finished round of changes, then mark the PR ready for CI.
- Pushes to a ready PR skip Playwright e2e. Add the `run-e2e` label for a fresh e2e result before merging, and remove it
  to go back to iterating, since every push runs e2e while it is on. `.github/workflows/e2e.yml` has the full rules.
- Fill in `.github/pull_request_template.md`: Problem, Change, Verification. Verification says what you ran and what you
  observed; "tests pass" alone is not enough. UI changes need before and after screenshots. End with the model and
  harness that did the work.
- Upload PR screenshots and recordings to GitHub. Never commit PR-only assets.
- One request is one PR. Split only when asked.
- CodeRabbit reviews only when asked, and reviews are limited. Comment `@coderabbitai review` when you mark a PR ready
  if a mistake in it could:
  - expose data or bypass access: auth, share links, credentials, viewer queries
  - lose or corrupt data: migrations, saving, snapshots, blob storage, backups
  - return wrong results: the query planner, caching
  - stall the server: jobs, concurrency, rate limits, transactions
  - break or compromise a release: workflows, Dockerfile, release scripts
- Skip CodeRabbit for docs, copy, styling, tests and mechanical refactors. If unsure, ask for the review. Ask again
  only if the fixes add new logic in the areas above. If it is rate limited, tell the developer instead of waiting or
  retrying.
- Say in Verification whether the PR needs a CodeRabbit review, and why.

## Releases

Follow the [release guide](docs/operations/01_release.md) when preparing or publishing a release.
Determine the next version from all changes since the last stable release.

## Issues, plans and docs

- Issues and specs live in GitHub Issues on this repo; use the `gh` CLI. Triage labels: `needs-triage`, `needs-info`,
  `ready-for-agent`, `ready-for-human`, `wontfix`.
- Do not commit implementation plans, research notes, decision logs or agent scratch files. Track work in its issue. A
  merged PR is the implementation record.
- Most changes need no doc change; agents can read the code. `docs/internals/` holds decisions and their reasons,
  constraints that span components, and traps that are hard to see from the source. Before adding a paragraph, ask
  what a maintainer would get wrong without it. Don't list fields, files or constants, and don't append history: when a
  decision changes, rewrite the text.
- `docs/user/` helps people run and use QueryCast, in the product's voice. `docs/operations/` holds maintainer
  runbooks.

## Where code lives

- `src/document`: the `Report` type (the contract between every layer and the server), its store with undo, and
  serialisation with migrations.
- `src/query`: the query planner. Builds SQL for every chart and control from one plan, in DuckDB or BigQuery dialect.
- `src/data`: data sources: adding and refreshing them, type inference, file formats, Google Sheets, asking the server for
  results.
- `src/persistence`: the report and file repositories, over HTTP, and the IndexedDB copy of unsaved edits.
- `src/widgets`, `src/components`, `src/ui`, `src/hooks`, `src/app`: charts, the editor UI, runtime UI state and app wiring.
- `server`: one Hono app (`app.ts`) with Kysely over SQLite or Postgres, a blob store, DuckDB, auth, share links, Google
  and BigQuery. `main.ts` is the CLI.
- `e2e`: Playwright specs. `scripts`: build, release and data sync scripts.

### Internal docs by area

Read the matching doc before changing code in that area.

| Area | Read first |
| --- | --- |
| Overall shape, stores, the two apps | [01_architecture.md](docs/internals/01_architecture.md) |
| Report document, widgets, migrations | [02_document-model.md](docs/internals/02_document-model.md) |
| Data sources, query planner, snapshots | [03_data-sources.md](docs/internals/03_data-sources.md) |
| Server, database, blob store, jobs | [04_server.md](docs/internals/04_server.md) |
| Auth, workspaces, share links, access checks | [05_auth-and-sharing.md](docs/internals/05_auth-and-sharing.md) |
| Google sign-in, stored credentials, refresh | [06_google-credentials.md](docs/internals/06_google-credentials.md) |
| Writing and running tests | [07_testing.md](docs/internals/07_testing.md) |
| Editor UI primitives, focus, styling | [08_editor-ui.md](docs/internals/08_editor-ui.md) |
| Performance budgets, caches, rate limits | [09_performance.md](docs/internals/09_performance.md) |
| Adding chart types, responsive layout, RGL | [10_widgets-and-layout.md](docs/internals/10_widgets-and-layout.md) |

## Taste

- Default to no comment. Write one only for a constraint, external quirk or invariant the code can't show, in 1–4 lines.
  Never reference issue numbers, specs or plan documents in comments; git history records them. Reasoning that spans
  components goes in `docs/internals/`. `querycast/no-low-value-comments` enforces the mechanical part.
- Network calls live in `src/app` action modules, `src/persistence` and the `src/data` clients. Never call `fetch` in
  components, hooks or widgets.
- A new server route guards, parses, calls a store or service, and maps the result. Use Kysely's query builder; raw
  `sql` only for what it can't express, and it still runs on SQLite and Postgres.
- Errors a user sees are typed (`LiveQueryError`, `SheetError` and so on) and worded for that user. A viewer never sees
  a stack trace or a warehouse's own message.
- React effects only sync with outside systems (ECharts, the DOM, the network). Derive values in render and act
  in event handlers.
- React Compiler memoizes components and hooks; don't write `useMemo`, `useCallback` or `memo`. The build fails on a
  component it can't compile. See [01_architecture.md](docs/internals/01_architecture.md#react-compiler).
- Let TypeScript infer types. No new `any` outside tests unless a library's types require it (as
  Kysely's sometimes do).
- New dependencies need a reason in the PR body.
- If a rule here fights the task in front of you, say so and get a human sign-off before breaking it.
