# Performance

Local sources keep every row in an editor's browser, so interactions run against local DuckDB-WASM. View links ask DuckDB
on the server instead. Live sources query where the data lives, behind browser and server caches and rate limits. [03_data-sources.md](03_data-sources.md) explains the
split.

## Measuring

Tests never assert on wall-clock time ([07_testing.md](07_testing.md#waiting-and-flakiness)). Speed is measured with
three opt-in checks:

| Check                       | Run                                          | Source                                                                    |
| :-------------------------- | :------------------------------------------- | :------------------------------------------------------------------------ |
| Interaction latency, 1M rows | `bun run perf:1m`                            | [`perf-1m.mjs`](../../scripts/perf-1m.mjs)                                |
| Snapshot open, 1M rows       | `QUERYCAST_PERF=1`, server e2e project      | [`snapshots.spec.ts`](../../e2e/server/snapshots.spec.ts)                 |
| Bound sheet open             | `QUERYCAST_PERF=1`, server e2e project      | [`bound-sheets.perf.spec.ts`](../../e2e/server/bound-sheets.perf.spec.ts) |

`perf:1m` times filter, date-range and cross-filter interactions on a generated 1M-row report, with a fresh filter value
each run so the query cache can't answer. The target is about 200 ms; nothing fails automatically. The script's header
lists its flags. The snapshot open check holds the only wall-clock assertion in the repo. The bound sheet check logs
timings and asserts which snapshot is downloaded.

## Local-source invariants

Breaking any of these shows up at once in `perf:1m`:

- **Load once, query locally.** Filters, cross-filters, sorting, paging and drill-down run SQL against the loaded table.
  They never re-fetch rows or rebuild it.
- **One serial worker.** DuckDB-WASM runs one query at a time ([`duckdb.ts`](../../src/data/duckdb.ts)), so every extra
  statement an interaction triggers adds to the wait. An isolated interaction sends all its queries immediately. When input
  supersedes an unfinished request, the [local queue](../../src/query/localQueue.ts) sends one job at a time until
  the worker catches up. Each chart or control replaces its pending work in place. Moving it to the back on every
  input would starve later charts during a drag. A longer debounce leaves the worker idle while the user waits.
- **Rows stay sorted by date.** `typedTableSql` ([`cast.ts`](../../src/data/cast.ts)) sorts the table by its first date
  field, so date filters skip most row groups (about 3x faster on 1M rows). Typed snapshots keep that order on disk and
  load without an `ORDER BY`. Don't drop the sort or reorder rows when exporting a snapshot.
- **Low-cardinality text is a sorted ENUM.** `createEnumTypes` ([`csv.ts`](../../src/data/csv.ts)) makes ENUM order equal
  text order, so grouping and filtering run 3 to 4x faster without changing results. A failed build falls back to
  VARCHAR.
- **Reopening skips the load.** A valid typed snapshot ([`typedSnapshot.ts`](../../src/data/typedSnapshot.ts)) skips
  parsing, casting and sorting. The raw table loads only when a user edits schema or types
  ([`rawTable.ts`](../../src/data/rawTable.ts)).
- **Snapshots register as buffers.** Parquet makes many small reads, which cost about 0.65 s extra on 1M rows through a
  file handle, so `shouldRegisterAsBuffer` ([`fileSource.ts`](../../src/data/fileSource.ts)) copies snapshots into
  memory. Large local CSVs stay file handles.
- **SQL must stay byte-stable.** Query results are cached by SQL hash ([`store.ts`](../../src/query/store.ts)), so a
  planner change that alters SQL text for the same query makes repeated interactions miss
  ([03_data-sources.md](03_data-sources.md#one-planner-several-dialects)).

## View links on local sources

The server answers in milliseconds (a few for most charts on 1M rows), so the round trip is most of the wait, and a
viewer downloads neither the rows nor DuckDB.

- **The first query pays for the table.** It copies the data snapshot from the blob store, then casts and sorts it.
  Everyone after that shares the table until it is evicted, the data changes or the server restarts.
- **No result cache.** Looking one up would cost about as much as the query.
- **Reports take turns.** The report with the fewest statements running goes next, so one busy link can't hold up the
  rest. Its rate limits are far above a warehouse's, since a query costs only this server's time.

## Live-source caching and rate limits

Live queries wait on the warehouse, so speed and cost both depend on caching, sharing and caps at each end:

- **Cosmetic edits never re-query.** `projectWidgetForQuery` ([`liveProtocol.ts`](../../src/query/liveProtocol.ts))
  strips layout and visual style from requests, so they never reach the warehouse or invalidate a cache.
- **Slow jobs don't block fast queries.** The browser caps live requests per data source
  ([`liveQuery.ts`](../../src/data/liveQuery.ts)) and frees a slot when the server answers 202. Aborts wait one
  microtask, so a StrictMode remount reuses the running query instead of starting another.
- **A freshness change applies at once.** The server cache ([`cache.ts`](../../server/live/cache.ts)) checks each
  entry's age against the current freshness on read. Binding edits bump the revision in SQL, so an older in-flight query
  can't write into a newer revision's cache.
- **Identical misses share one job.** Concurrent misses for the same statement, revision, billing project and byte cap
  join one warehouse job ([`service.ts`](../../server/live/service.ts)).
- **Limits count statements, not requests.** Rate limits apply only to cache misses
  ([`rateLimit.ts`](../../server/bigquery/rateLimit.ts)) and are set through `QUERYCAST_BIGQUERY_*`
  ([`settings.ts`](../../server/settings.ts)), which apply to every live source. Each PostgreSQL connection also runs at
  most a few statements at once per server instance; the rest queue. A caller refused only by the in-flight cap waits briefly before a 429, so a
  page of widgets doesn't fail at once. BigQuery enforces each source's `maximumBytesBilled` itself.
