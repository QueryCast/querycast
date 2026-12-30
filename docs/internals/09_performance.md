# Performance

Every query is a round trip to the server. DuckDB there answers local sources from a data snapshot in milliseconds, so
the network is most of the wait. Live sources query where the data lives, behind browser and server caches and rate
limits. [03_data-sources.md](03_data-sources.md) explains the split.

## Measuring

Tests never assert on wall-clock time ([07_testing.md](07_testing.md#waiting-and-flakiness)). Speed is measured with
two opt-in checks:

| Check                       | Run                                          | Source                                                                    |
| :-------------------------- | :------------------------------------------- | :------------------------------------------------------------------------ |
| Interaction latency, 1M rows | `bun run perf:1m [--delay 100]`             | [`perf-1m.mjs`](../../scripts/perf-1m.mjs)                                |
| Snapshot open, 1M rows       | `QUERYCAST_PERF=1`, server e2e project      | [`snapshots.spec.ts`](../../e2e/server/snapshots.spec.ts)                 |

`perf:1m` uploads a generated 1M-row file to a throwaway server and times filters, new charts and edits to metrics,
formulas and column types, with a new value each run so the browser's cache can't answer. The target is about 200 ms on a
nearby server and 350 ms at `--delay 100`; nothing fails automatically. A new column type rebuilds the table, so it grows
with the rows: about 0.6 s at 1M and 6 s at 10M on two cores. The snapshot open check holds the
only wall-clock assertion in the repo.

## Local sources

Breaking any of these shows up in `perf:1m`, most of them only with `--delay`:

- **One request per change.** Each chart asks for everything it needs in one request, as do a source's preview, parse
  errors and columns. A second request that waits for the first doubles the delay.
- **Rows stay sorted by date.** `typedTableSql` ([`cast.ts`](../../src/data/cast.ts)) sorts the table by its first date
  field, so date filters skip most row groups (about 3x faster on 1M rows).
- **The first query pays for the table.** It copies the data snapshot from the blob store, then casts and sorts it.
  Everyone after that shares the table until it is evicted, the data changes or the server restarts. Changing a column's
  type makes a new table; changing a formula doesn't.
- **The engine is loaded before the server answers anything.** Some hosts give a virtual machine memory only as it is
  first touched: on ours 96 MB took up to 8 s the first time and 0.1 s after. Loading DuckDB on the first query put
  that on whoever opened a report first.
- **No result cache on the server.** Looking one up would cost about as much as the query.
- **Superseded queries are cancelled.** A drag sends many, and the ones nobody waits for must not hold up the last.
- **Workspaces and reports take turns.** The workspace with the fewest statements running goes next, then its data
  snapshot with the fewest, and each workspace is capped to a share of running statements and the waiting line so one
  busy workspace, report or view link can't hold up or fill the line for the rest. Per-source statement limits are far
  above a warehouse's, since a query costs only this server's time.
- **Files are compressed before they are sent**, in parts side by side. On a slow connection sending is most of an
  upload's time.

## Live-source caching and rate limits

Live queries wait on the warehouse, so speed and cost both depend on caching, sharing and caps at each end:

- **Cosmetic edits never re-query.** `projectWidgetForQuery` ([`liveProtocol.ts`](../../src/query/liveProtocol.ts))
  strips layout and visual style from requests, so they never reach the warehouse or invalidate a cache.
- **Batched streaming and server-side coalescing.** Sibling widget queries that mount or filter together batch in one
  microtask over `/live/batch` (`liveQuery.ts`), streaming NDJSON results as each widget finishes so cache hits paint at
  once and slow jobs never hold up fast charts. For live sources, `withSource` (`src/data/sourceRequest.ts`) sends only
  fields referenced by each query (plus transitive formula dependencies and the default date field), and a batch pools
  repeated fields once and hashes `liveQuerySchemaSignature`, so wide tables stay under one TCP initial congestion
  window and never add an extra upload round trip. On live sources, the server folds same-`WHERE` simple aggregate
  statements and non-date-aligned comparison tables into fewer warehouse scans (`server/live/coalesce.ts`), keeping
  different-`WHERE` periods in parallel scans rather than `OR`/`CASE WHEN` merges, and caches every original statement
  individually (falling back to separate statements if a combined scan hits a byte cap). Aborts wait one microtask, so a
  StrictMode remount reuses the running query instead of starting another.
- **A freshness change applies at once.** The server keeps a small in-memory LRU cache ahead of the database cache
  ([`cache.ts`](../../server/live/cache.ts), [`service.ts`](../../server/live/service.ts)), and both check each entry's
  age against the current freshness on read. Binding edits bump the revision in SQL, so an older in-flight query can't
  write into a newer revision's cache.
- **Identical misses share one job.** Concurrent misses for the same statement, revision, billing project and byte cap
  join one warehouse job ([`service.ts`](../../server/live/service.ts)).
- **Two layers of rate limits.** Query and job-poll routes apply an in-memory per-caller request and concurrency limit
  (per signed-in person and per view link) before report lookup and compilation, so invalid and refused requests count
  too and a tight retry loop skips auth database lookups during a short cool-down. Warehouse rate limits count
  statements on cache misses alone (`rateLimit.ts`, set through `QUERYCAST_BIGQUERY_*` in `settings.ts`) and apply to
  every live source. Each PostgreSQL connection also runs at most a few statements at once per server instance; the rest
  queue. A caller refused only by the in-flight cap waits briefly before a 429, so a page of widgets doesn't fail at
  once. BigQuery enforces each source's `maximumBytesBilled` itself.
- **Box plot quartiles stay exact, with outliers off by default on live sources.** `quartilesCte`
  ([`dialect.ts`](../../src/query/dialect.ts)) computes exact continuous quartiles in every dialect. On BigQuery,
  `PERCENTILE_CONT` is a window function that sorts each category on one worker, so a very large table with few
  categories can hit BigQuery's worker-memory limit, and **Show outliers** adds two more scans of the table for the
  Tukey whiskers and outlier points, all billed by the warehouse. Live sources therefore default `boxplotOutliers` to
  off (one scan, whiskers at min and max) and authors can opt in per chart. Local sources default it to on: the server's
  DuckDB reads a data snapshot of bounded size, where the extra scans are cheap.
