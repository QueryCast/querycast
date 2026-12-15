# Data sources and queries

Every data source is one of two kinds, and a new source picks one. `isLiveSource()` in `src/document/types.ts` is the only
place that decides; code that needs to know checks the kind, never a source type.

People add a source through one connector registry (`src/components/connectors/registry.tsx`): the empty report and the
"Add data" gallery only render it. A new source is one entry there, which also says when it can't be added in this app
or server and why, so no add-data button decides that for itself.

| | Local source | Live source |
| --- | --- | --- |
| Where queries run | DuckDB-WASM in the browser; through a view link, DuckDB on the server | Where the data lives, through the server |
| What reaches the browser | Every row; through a view link, query results only | Query results only |
| Works without a server | Yes | No |
| Caching | Query results in memory; snapshots in IndexedDB | A result cache in the server database, per binding |
| Today | Files (CSV, TSV, Excel, Parquet, JSON), Google Sheets | BigQuery, PostgreSQL |

## One planner, several dialects

`src/query` builds the SQL for every chart, pivot, heatmap, comparison, row count, control option list, saved filter,
parameter and formula from one plan. The differences between engines sit behind `src/query/dialect.ts`, which provides
only the pieces that differ (quoting, date functions, casts). There is no second planner.

- A feature one dialect can't express throws `DialectError` while compiling. It never falls back to a different query.
- The DuckDB dialect's output must not change by a byte unless intended: it is the local result cache key, and
  `src/query/*.test.ts` asserts it verbatim. An unexpected SQL diff is a regression, not a fixture to update.
- Every new query feature is written and tested for every dialect.
- A metric's **Show as** is a window over the filtered groups, computed before any row limit, page or category limit,
  so a share is of the filtered total and a running total continues across pages. Each comparison period computes its
  own windows before the periods are joined, which lines up only when dimensions order the rows: under a metric sort a
  running total or change pauses the comparison. Date gaps are filled in the chart, not in SQL, so the chart holds a
  running total through a filled bucket and a change compares with the last row that has data. A previous period's
  categories need not be on the current axis, so its running total is read through its own dates. A totals row has no
  groups of its own: its share sums the table's groups, which its builder must be given.

## Local sources

DuckDB-WASM runs in a web worker (`src/data/duckdb.ts`), loaded lazily. Type inference (`src/data/infer.ts`) samples the
rows and picks boolean, number, date or text, strictly: a value that doesn't fit makes the column text. The user can
override any type. Keep it that simple: don't add heuristic repair or guess at schema drift.

Every file format reads into the same all-text raw table, so snapshots, export with data and re-attaching never know
which format a source came from (`src/data/fileFormats.ts`). DuckDB-WASM reads CSV, TSV, Parquet and JSON itself, casting
every column to text; its JSON extension is bundled like Parquet's and loads the first time a JSON file is read. Its Excel
reader needs DuckDB 1.2, so `src/data/xlsx.ts` turns one sheet of a workbook into CSV in the browser first. The sheet is
kept by name on the source, so reopening and re-attaching read the same one. A file is matched by extension, so a stored
data snapshot is told apart from a Parquet file the user adds by its MIME type alone.

How a local source's rows are stored:

- **Data snapshot**: the raw rows as one all-text Parquet file, the source of truth. The report holds only its hash, row
  count and date. On a server it lives in the blob store under `<workspace id>/<sha256>`; the browser uploads and
  downloads it straight from storage through signed URLs (`src/data/snapshots.ts`).
- **Typed snapshot**: an optional second Parquet file with the typed, date-sorted table, so a report opens without
  converting types again. What is needed to rebuild it exactly travels inside the Parquet file's metadata, and the report
  holds `{ hash, signature }`. A signature that no longer matches the fields means it is ignored and the source opens from
  the data snapshot (`src/data/typedSnapshot.ts`).
- **Browser cache**: downloaded snapshots are cached in IndexedDB by hash, with least-recently-used eviction. Every read
  re-checks the hash; any storage failure is a cache miss (`src/persistence/snapshotCache.ts`).
- **No server**: the static app keeps the original file in IndexedDB per report. A report with no snapshot and no stored
  file asks whoever opens it to attach the file.

Google Sheets are local sources. Public and published sheets are fetched by each browser. A private sheet is read with
its owner's Google account into a data snapshot everyone shares, which the server can keep fresh. See
[06_google-credentials.md](06_google-credentials.md).

### View links

A view link's holder may see what the report shows and nothing else, so its local sources' rows stay on the server.
`queriesOnServer()` (`src/ui/store.ts`) sends those queries down the live sources' path below, where
`server/duckdb/service.ts` is one more backend: it compiles the saved widget for native DuckDB and reads the data
snapshot the report's own rows name. Share links can't download data snapshots or typed snapshots
(`server/access.ts`), and a view link never starts DuckDB-WASM.

- **Public sheets are the exception.** The viewer's browser reads them from Google, where anyone can read them anyway.
  The server holds no data snapshot of one.
- **Editors stay in the browser.** The backend refuses them, so a report has one engine per audience. Opening a saved
  version is editing too, though it looks read-only.
- **Two DuckDB versions must agree.** The browser's is older than the server's. They share `duckdbDialect`, except that
  native DuckDB's `date_trunc` answers a timestamp, so `server/duckdb/values.ts` casts date buckets back to dates and
  turns results into the values DuckDB-WASM returns. Check both when upgrading either.
- **New data shows at once.** The server answers from the newest data snapshot, so a view link asks everything again as
  soon as it learns of one, instead of offering **Update**: otherwise one page would mix old and new numbers.

## Live sources

A live source can hold far more rows than a browser can load, so each chart and control sends its query to where the data
lives and only the result comes back (`src/data/liveQuery.ts`, `server/live/`). Each warehouse plugs a backend into the
shared service (`server/bigquery/`, `server/postgres/`); routes, caching, viewer scoping and limits are written once.

- **The browser sends query specs, never SQL** (`src/query/liveProtocol.ts`). The server compiles them with the shared
  planner against the table in its own binding row. A viewer's spec is resolved from the saved report: the widget, fields,
  saved filters and parameters a viewer sends are ignored, and parameter values are checked against what the report
  allows. Errors shown to viewers are redacted.
- **Owner's credentials only.** The server runs queries with the stored credential or connection of whoever connected
  the source, so every viewer sees what they can read. The UI says so when a table is connected.
- **Result cache.** Keyed by binding, binding revision and the SQL's hash, with the data freshness setting (including no
  cache). "Refresh now" bypasses it and re-reads the table's schema.
- **Cost and abuse limits.** Rate limits and in-flight caps per viewer and per binding apply to cache misses; those
  limits are server settings (`server/settings.ts`). Each BigQuery source can also set a maximum bytes billed per query,
  which the warehouse enforces.
- **Downloads are widget requests too.** A chart's CSV download sends `download: true`: the server plans the same widget
  (a viewer's from the saved report) over every page of a paged table, runs only its main query under the same cache and
  limits, and marks a result cut off at the row cap `truncated` so the download can say so.
- **Slow queries are jobs.** The server answers 202 with a job id and the browser polls; aborting cancels the job, best effort.
- Interactions wait on the warehouse (about 1–3 s uncached).

### PostgreSQL

A PostgreSQL source points at a stored connection: host, database, user and password, sealed with the credentials key
like Google tokens ([06_google-credentials.md](06_google-credentials.md)). It belongs to the editor who added it, and
neither it nor its host reaches viewers or the report JSON.

- **Read-only by construction** (`server/postgres/client.ts`). Each statement runs in a `READ ONLY` transaction with a
  statement timeout, through the extended protocol (one statement, never a `;` list) and inside `DECLARE … CURSOR`,
  which refuses data-modifying statements; rows stop at a fixed cap and the transaction always rolls back. Advise a
  read-only database role anyway: the guard limits what QueryCast runs, not what the role may do.
- **Where it may connect** (`server/postgres/network.ts`). The host is resolved once, every address checked, and the
  connection opened to the checked address, so DNS can't swap it afterwards. Link-local and metadata addresses are always
  refused. Loopback and private ranges follow `QUERYCAST_POSTGRES_PRIVATE_NETWORKS`, denied by default with personal
  workspaces: where strangers sign in, a connection form is otherwise a probe into the server's own network.
- **PostgreSQL 16 or later.** The dialect relies on unaliased subqueries in `FROM` and `ANY_VALUE`. Postgres has no
  `QUALIFY`, so `dialect.qualify` wraps the query instead.
- **Text sorts by the database's collation.** DuckDB and BigQuery sort by code point, so the order of text values (and
  which ties make a top N) can differ from a CSV of the same rows. Accepted: forcing `COLLATE "C"` would surprise anyone
  used to their database's order and defeat its indexes.

Rejected for live sources: copying a table into a local snapshot (only works for tables already summed down), a local
summary table (distinct counts, medians and percentiles don't roll up), a local cache of control values (can't answer
cascading filters), viewer's credentials from the browser (a second execution path and per-browser cache), and SQL from the
browser (anyone with a view link could run anything on the owner's account).
