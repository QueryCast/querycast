# Testing

## What to test

- **Proof is not a permanent test.** Every fix needs proof in the PR's Verification section: a repro command, a temporary
  test, a screenshot or a trace. Delete temporary tests before committing unless they clear the keep bar. Zero new tests
  is a normal outcome for a narrow fix.
- **Keep bar.** Commit a new test only when both are true:
  1. It catches a realistic regression that TypeScript, lint and the existing tests miss.
  2. Users would hit it and we'd drop work to fix it, or it guards a high-stakes area: access checks and share links,
     credentials, data loss or corruption, migrations, the query planner's results, or a documented performance budget.
- **Leave out:** what types already guarantee, trivial logic, mirrors of mock calls, props rendered to markup, exotic edge
  cases with harmless outcomes, cosmetic UI (copy, ordering, spacing, focus), and extra table rows that take the same
  branch as an existing row.
- **Extend before you add.** Add a row or an assertion to an existing test before writing a new one, and almost never add
  a new test file for one bug fix. Test at one layer: the lowest one that fails before the fix.
- **E2E is the most expensive layer.** Add a Playwright spec only when the behaviour clears the keep bar and needs a real
  browser and server. Logic a component calls gets a unit test instead.
- **In review,** asking for a test means naming the realistic regression it would catch and why existing checks miss it.

## Waiting and flakiness

- Never sleep to make a test pass: no `setTimeout` waits, `Bun.sleep` or `page.waitForTimeout`. Await the promise,
  response or event that marks the milestone; in e2e, use web-first assertions (`await expect(locator)...`). Don't
  hand-roll a polling loop either: use `vi.waitFor` or `expect.poll`.
- No retries and no per-test timeouts to get a flaky test green. Fix the flake.
- Assert on results and counts, not elapsed time (`Date.now()`, `performance.now()`), except in the perf script.
- A skipped test needs a tracking issue on the line above: `// quarantine: #123 <why>`.
- Lint enforces these rules on test files, and the no-sleep rule on test helpers too. Simulated network delays are
  only allowed inside `*.route(...)` or fetch-mock handlers; in e2e, wait for a chart to finish drawing with `[data-echarts="ready"]`.

## Suites

| Suite | Runner | Where | Command |
| --- | --- | --- | --- |
| Client unit and widget results | Vitest (Node) | `src/**/*.test.ts` | `bun run test`, or `bunx vitest run <files>` |
| Server | Bun | `server/**/*.test.ts` | `bun run test:server`, or `bun test ./server/<path>` |
| End to end | Playwright (Chromium) | `e2e/` | `bun run e2e`, or `bunx playwright test <spec>` |

- Prefix server paths with `./` (`bun test ./server/...`), or Bun also picks up the e2e specs.
- Widget-results tests run the planner's SQL on the DuckDB the server uses (`src/test/duckdbNode.ts`). Test the SQL and
  the real results, not mocks of DuckDB.

## Contracts

Interfaces with more than one implementation share one test suite that every implementation must pass:

- Report and file repositories: `src/persistence/repositoryContract.ts` (HTTP, and the in-memory one unit tests use).
- Blob stores: `server/blobs/blobStoreContract.ts` (local disk and S3).
- The report API: `server/reportApi.contract.test.ts`.

## Databases and storage

- Server tests run on SQLite by default, and on Postgres when `TEST_DATABASE_URL` is set. CI runs both. PostgreSQL
  source tests run only then, against that database in a schema of their own (PGlite lacks the cursor and cancel support
  they need).
- ClickHouse source tests run when `TEST_CLICKHOUSE_URL` (`http://user:password@host:port`) is set, as in CI's Postgres
  job. The user must be able to create databases and users. ClickHouse is one binary, so
  `clickhouse server` in a scratch directory is enough.
- MySQL source tests run when `TEST_MYSQL_URL` is set (`mysql://user:password@host:port/database`), in databases of their own
  that the user must be allowed to create. CI runs them with the SQLite server tests.
- With no local Postgres, use a PGlite wire server. Install `@electric-sql/pglite` and `@electric-sql/pglite-socket` in a
  scratch directory outside the repo, run `bunx pglite-server -p <port> -m 20` there, then
  `TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/postgres bun test ./server/<path>`.
- The S3 blob store tests need a bucket, named by the `TEST_S3_*` variables (CI starts MinIO).

## External services

Tests never call Google, BigQuery or an OIDC provider. Use the fakes in `server/test/` and `e2e/`.

`fakeDatabricks.ts` proves the client, not the SQL. Before releasing a change to the Databricks dialect or client, run it on
a real workspace, whose principal may also create a table in one schema:

```bash
TEST_DATABRICKS_HOST=… TEST_DATABRICKS_WAREHOUSE_ID=… TEST_DATABRICKS_CLIENT_ID=… TEST_DATABRICKS_CLIENT_SECRET=… \
  TEST_DATABRICKS_SCHEMA=<catalog>.<schema> bun test --timeout 120000 ./server/databricks/dialectParity.test.ts
```

Run it once more with `TIMEZONE America/New_York` in the workspace's SQL configuration parameters, since an administrator
can change the default.

## End to end

`playwright.config.ts` has three projects: `app` (the Vite dev server in front of a
real server, for the specs that read `window.__qc`), `server` (the built app on a real server) and `google` (a server wired to the fake Google and BigQuery). Ports come from
`e2e/ports.ts`, so several checkouts can run e2e at once. The specs of a project share one server and its library, so find a
report by its address or a unique name, never by its place in the list. Specs under `e2e/server/` hit the real server and
never fulfill `/api/` responses with `page.route()` (lint-enforced; abort/continue for fault injection or observation is fine).

A bare `bunx playwright test <spec>` builds `dist/` and starts every server. For one spec, start only its project's
server: `PW_SERVERS=<app|server|google> bunx playwright test --project=<same> <spec>`, adding `PW_SKIP_BUILD=1` when
`dist/` is already fresh.

When CI runs e2e: [Pull requests](../../AGENTS.md#pull-requests) in AGENTS.md.

## Performance

Run `bun run perf:1m` for changes to the query path or the query engine. [09_performance.md](09_performance.md) covers
what it measures and the other performance checks.
