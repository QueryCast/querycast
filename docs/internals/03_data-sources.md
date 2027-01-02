# Data sources and queries

Every data source is one of two kinds, and a new source picks one. `isLiveSource()` in `src/document/types.ts` is the only
place that decides; code that needs to know checks the kind, never a source type.

People add a source through one connector registry (`src/components/connectors/registry.tsx`): the empty report and the
"Add data" gallery only render it. A new source is one entry there, which also says when it can't be added in this app
or server and why, so no add-data button decides that for itself.

| | Local source | Live source |
| --- | --- | --- |
| Where queries run | DuckDB in the server, on the source's data snapshot | Where the data lives, through the server |
| What reaches the browser | Query results | Query results |
| Caching | The browser's results; the typed table on the server | The browser's results; a result cache in the server database, per binding |
| Today | Files (CSV, TSV, Excel, Parquet, JSON), Google Sheets | BigQuery, PostgreSQL, ClickHouse, MySQL, MotherDuck |

Both kinds go down one path. The browser sends query specs, never SQL (`src/query/liveProtocol.ts`,
`src/data/liveQuery.ts`); `server/live/service.ts` works out what the caller may ask, compiles it with the shared planner
and hands the statements to the source's backend (`server/duckdb/`, `server/bigquery/`, `server/postgres/`, `server/clickhouse/`, `server/mysql/`).

- **Editors send drafts.** A signed-in editor's chart, fields, filters and parameters are compiled as sent, saved or not.
  Which table or data snapshot they run on still comes from the server's own rows: a request can pick among the
  snapshots this server recorded for that source (`snapshotHashOf()`), never name another.
- **Viewers send a widget id and what they clicked.** Everything else comes from the saved report, and errors are
  redacted. See [View links](#view-links).
- **One request does one job.** A column-type change or a page of charts waits for the round trip each time it has to ask
  again, so a new feature asks for all it needs at once (the data source editor's `profile` request is the model).

## Saved sources

A source's data and connection are kept once per workspace, in a **saved source**, and reports link to it
(`server/sources/`). Adding a source inside a report saves it with the report's next save, so there is one kind of
source, not a private and a shared one. Two exceptions stay the report's own: what someone outside the workspace added, and
a private sheet uploaded but not connected yet.

- **It is a document.** A saved source is a row in `reports` with `kind = 'data'`, holding one data source and an empty
  page. Uploads, bindings, refreshes, versions, blob references, gc and the editor work on it as on any report. Anything that
  lists or counts reports must leave these rows out.
- **A source has the same id in its saved source and in every report**, and `saved_source_links` says which saved source
  a report's id stands for. Whatever looks up a source's binding, file or snapshot asks `keeperOf()` first; going straight
  to the report's own id finds nothing. This is also why a report can't hold two saved sources that began as copies of one.
- **The data is shared, the settings aren't.** A report's JSON keeps its own name, fields, formulas and parameters, and
  reading it puts the saved source's current row count, snapshot, file name and sheet over what it was saved with
  (`withSavedData()`). Until a second report uses a source, what someone sets up in the report goes to the saved source too
  (`keepAlike()`), unless it was changed there first, so the next report starts from it.
- **A link to nothing means no data.** After a saved source is deleted the link stays, pointing nowhere. Without it
  the report would count as having data of its own, and what its JSON still names would be trusted again. New data for it
  removes the link, in the transaction that stores the data.
- **Who may use one** is in [05_auth-and-sharing.md](05_auth-and-sharing.md#saved-sources).
- Removing a source from a report leaves its link to gc's grace, or for as long as a version has the source, so undo and
  restoring a version bring the data back.
- **A duplicate of a report, or an import of its export,** gets links to the sources it still has, never their bytes, or
  deleting a source would leave its data in every copy. Save a copy goes to another workspace, so it does take the bytes.
  An import whose source is gone or has other data by now saves its own, and a live source, which has no snapshot to
  recognise it by, has to be connected again. What a duplicate's maker may not use arrives with no data, as if it were
  deleted.

Rejected: tables of their own, which would have given bindings, uploads, versions and references a second owner to handle
everywhere, and copying each change into every report that uses a source, which leaves reports disagreeing when one copy fails.

## One planner, several dialects

`src/query` builds the SQL for every chart, pivot, heatmap, comparison, row count, control option list, saved filter,
parameter and formula from one plan. The differences between engines sit behind `src/query/dialect.ts`, which provides
only the pieces that differ (quoting, date functions, casts). There is no second planner.

- A feature one dialect can't express throws `DialectError` while compiling. It never falls back to a different query.
- The DuckDB dialect's output must not change by a byte unless intended: `src/query/*.test.ts` asserts it verbatim. An
  unexpected SQL diff is a regression, not a fixture to update.
- Every new query feature is written and tested for every dialect.
- A pivot table's result has one row per table row, with its cells packed into one text column. A row per cell reaches a
  source's row cap after a few hundred table rows, and a SQL column per cell passes PostgreSQL's column limit. Totals and
  column headers come first, so a cap only cuts rows off the bottom. Only the CSV download, a line per cell, differs.
- A metric's **Show as** is a window over the filtered groups, computed before any row limit, page or category limit,
  so a share is of the filtered total and a running total continues across pages. Each comparison period computes its
  own windows before the periods are joined, which lines up only when dimensions order the rows: under a metric sort a
  running total or change pauses the comparison. Date gaps are filled in the chart, not in SQL, so the chart holds a
  running total through a filled bucket and a change compares with the last row that has data. A previous period's
  categories need not be on the current axis, so its running total is read through its own dates. A totals row has no
  groups of its own: its share sums the table's groups, which its builder must be given.
- The same rows give the same numbers on every engine. Where engines disagree (half rounding, a negative `substring`
  start, week boundaries in `dateDiff`), the user docs decide, then Data Studio's behaviour, and the odd dialect is
  fixed if the fix writes each argument into the SQL once: calculated fields are written out where they are used, so an
  argument written twice doubles a chain of them at every step until it passes `MAX_SQL_LENGTH`. Where a fix would need
  an argument twice, the engine keeps its own behaviour and the user docs say so, as for `power()` on PostgreSQL,
  `round` digits that come from a field, and a negative `substring` start from an aggregate on PostgreSQL. `greatest`
  and `least` on BigQuery and MySQL are the exception: they write arguments again so that a blank one doesn't make the
  result blank. A number known
  while compiling (a written number, a parameter, or arithmetic on them) is folded, so `round` digits and a
  `substring` start given that way get the fixed behaviour. `formula.test.ts` checks that a chain of each function
  the rule touches grows in step with its length on every dialect.
  Each `server/*/dialectParity.test.ts` runs every formula and chart shape on DuckDB and a real server of its engine;
  BigQuery is checked by its SQL. Every `ORDER BY` ends with the dimensions it doesn't already sort on, so a limit keeps the
  same rows on every engine unless rows tie on text: PostgreSQL and MySQL sort text by its collation, DuckDB and BigQuery by
  code point. Results carry no NaN, Infinity or -0: results travel as JSON, which can't hold them, so every engine's
  decoder turns them into null and 0, and the server reads what the browser gets.

## Local sources

A local source is its **data snapshot**: the raw rows as one all-text Parquet file in the blob store, under
`<workspace id>/<sha256>`. The report holds only its hash, row count and date. Field types, parsing and formulas apply when
it is queried, so changing a type never rewrites the data, and an old report version reads the same file.

**Files.** The browser sends the file itself, compressed on the way when that helps; `server/duckdb/importer.ts` turns it
into a data snapshot and detects its fields. An upload is untrusted input, so the DuckDB that reads it reaches only that
file's own folder, and size, disk, time and the number read at once are limited.

- Every file format reads into the same all-text raw table, so snapshots, export with data and re-attaching never know
  which format a source came from (`src/data/fileFormats.ts`). A file is matched by extension, so a stored data snapshot
  is told apart from a Parquet file the user adds by its MIME type alone.
- Excel goes through `src/data/xlsx.ts`, in a process of its own (`server/duckdb/workbook.ts`): it is JavaScript reading
  XML someone else wrote, and a hostile workbook must not hold up the server. DuckDB's own Excel reader is an extension,
  which the server never loads. The sheet is kept by name on the source, so re-attaching reads the same one.
- Type inference (`src/data/infer.ts`) samples the rows and picks boolean, number, date or text, strictly: a value that
  doesn't fit makes the column text. The user can override any type. Keep it that simple: don't add heuristic repair or
  guess at schema drift.

**Google Sheets** become data snapshots too, through a binding the server keeps fresh. A public sheet is read by its link
with no credential, a private one with its owner's Google account. See
[06_google-credentials.md](06_google-credentials.md).

A source with no data snapshot (a report file from another server, or a report from before snapshots) asks an editor for
its file. Importing a report file drops the snapshots this server doesn't store, so that is how it asks.

### View links

A view link's holder may see what the report shows and nothing else. The server resolves their request from the saved
report: which widget, which fields, which filters a control or chart on it can make, at the date level the report shows.
A histogram's or box plot's value field is raw values that no aggregate hides, so it counts only where another widget
shows it: a viewer's bin click would be a range on it, and the browser doesn't offer one.
Share links can't reach data snapshots, previews or uploads (`server/access.ts`, `server/routes/sources.ts`), and a
report they open leaves out which Google Sheet a source reads and replaces each data snapshot's hash with one that only
shows when the data changed (`viewerHash()`).

New data shows at once: the server answers from the newest data snapshot, so a view link asks everything again as soon as
it learns of one, instead of offering **Update**. Otherwise one page would mix old and new numbers.

## Live sources

A live source's rows stay where they are: each warehouse plugs a backend into the shared service, and routes, caching,
viewer scoping and limits are written once.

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

### Adding a live connector

A connector supplies only what differs. Its binding rows, routes, result cache, limits and settings panel are shared, so
a new one needs no table and no migration of its own.

- **Server:** a `LiveConnector` (`server/live/connector.ts`), listed in `server/live/connectors.ts`: its query backend, how to
  check and read a table, and its errors. What it keeps per source goes in the binding's `target`, whose changes merge, so
  two at once don't undo each other. Mark a change `ownerOnly` when it spends the credential owner's money.
- **Browser:** a kind in `LIVE_SOURCE_KINDS`, which the compiler then asks for in `src/components/connectors/live.tsx`, and a tile
  with its connect dialog in `registry.tsx`. A source on a saved connection uses `LiveConnectDialog` with a form of its own,
  and the shared `liveTable` reference (PostgreSQL and BigQuery have older ones of their own).
- **SQL:** a dialect, if no existing one fits, with its formula differences in `src/query/formula/`. Prove it by giving
  `describeParity()` (`server/test/dialectParity.ts`) the engine: it compares every widget and formula with DuckDB over the
  same rows. See [above](#one-planner-several-dialects).
- **Credentials:** a connector with its own login uses `savedConnections()` (`server/live/savedConnections.ts`), which seals
  the login, serves the dialog's routes and limits how often anyone may try a host. One on Google uses the owner's Google
  credential, and every store action that follows a Google account must name its connector, or disconnecting Google would
  drop the others' bindings.
- **Safety:** a connector that opens a connection to a host someone typed must go through `resolveAllowedAddress()`
  (`server/live/network.ts`) and count what arrives with `createReceiver()` (`server/live/receiveBudget.ts`). Its errors
  are `ConnectionError`s, whose `detail` is the only place the database's own text may go.

### PostgreSQL

A PostgreSQL source points at a stored connection: host, database, user and password, sealed with the credentials key
like Google tokens ([06_google-credentials.md](06_google-credentials.md)). It belongs to the editor who added it, and
neither it nor its host reaches viewers or the report JSON.

- **Read-only by construction** (`server/postgres/client.ts`). Each statement runs in a `READ ONLY` transaction with a
  statement timeout, through the extended protocol (one statement, never a `;` list) and inside `DECLARE … CURSOR`,
  which refuses data-modifying statements; rows stop at a fixed cap and the transaction always rolls back. Advise a
  read-only database role anyway: the guard limits what QueryCast runs, not what the role may do.
- **The server may be hostile.** Anyone who can add a source can point it at their own, which need not honour a timeout or
  a row cap. So QueryCast closes a connection that takes too long or sends more than 32 MB, and the one that has sent the
  most when all of them together, across every connector, pass 256 MB.
- **Where it may connect** (`server/live/network.ts`). The host is resolved once, every address checked, and the
  connection opened to the checked address, so DNS can't swap it afterwards. Link-local and metadata addresses are always
  refused. Loopback and private ranges follow `QUERYCAST_PRIVATE_NETWORKS`, denied by default with personal
  workspaces: where strangers sign in, a connection form is otherwise a probe into the server's own network.
- **PostgreSQL 16 or later.** The dialect relies on unaliased subqueries in `FROM` and `ANY_VALUE`. Postgres has no
  `QUALIFY`, so `dialect.qualify` wraps the query instead.
- **Text sorts by the database's collation.** DuckDB and BigQuery sort by code point, so the order of text values (and
  which ties make a top N) can differ from a CSV of the same rows. Accepted: forcing `COLLATE "C"` would surprise anyone
  used to their database's order and defeat its indexes.

### ClickHouse

A ClickHouse source points at a stored connection too (URL, database, user, password), and is read over the HTTP
interface with no driver (`server/clickhouse/client.ts`). Where it may connect and the budget for what arrives are
PostgreSQL's; redirects are never followed.

- **Its settings are part of the dialect.** Each request sends the settings `clickhouseDialect.ts` is written for: NULLs
  from joins, empty aggregates and grouping sets, UTC, and column names that win over aliases. Without them the same SQL gives
  other numbers without an error, so run a query by hand only with them.
- **`readonly = 2`, never 1.** Level 1 refuses the settings above. A user locked to it, or one whose profile constrains
  one of them, gets an error that says what to change. Running with fewer settings instead would drop our own limits.
- **Cancelling is closing the connection**, which stops a query only with `cancel_http_readonly_queries_on_client_close`.
- **Errors can follow a 200.** `wait_end_of_query` makes the server hold its answer until it is sure; a line that isn't a
  row is read as an error anyway.
- **The row cap overshoots.** `max_result_rows` with `break` stops at the end of a block, so the client cuts at the cap.
- **ClickHouse 26.3 or later**, the oldest long-term release where `IN` takes a list with a column in it, which 25.8 refuses.
  CI runs that version.
- **Date-times are instants.** ClickHouse has no civil date-time: a column's time zone only says how it is written, so
  every one is read in UTC. Up to 26.3 dates end at 2299-12-31, and a later one in a filter becomes that day.
- **Integers wrap without an error.** 64-bit columns are widened before they are added up or negated.

### MySQL

Connections, network checks and byte limits are the ones above. What differs:

- **Read-only without a cursor** (`server/mysql/client.ts`). A statement runs in a `READ ONLY` transaction with
  `max_execution_time` and `sql_select_limit`, and multiple statements and `LOCAL INFILE` are left out of the handshake.
- **Stopping a query** takes a second connection, for `KILL QUERY`. A kill can arrive after its statement has ended, so a
  cancelled connection is closed, never reused.
- **`mysql2` is pinned to one version**, because the client overrides parts of it that aren't public: to count bytes inside
  TLS and rows as they are parsed, and to close on packets out of order. It also never settles a query on a connection we
  close, so the client does. Recheck all of it when upgrading. `disableEval` stays on: otherwise the driver compiles code
  from column names the server sends.
- **No boolean type.** Comparisons and `TINYINT(1)` columns come back as 1 and 0, so the planner says which result columns
  are true or false (`src/query/booleans.ts`).
- **Text follows the column's collation**, usually ignoring case and accents, in groups and filters as well as in sorting.
  Accepted, for the same reasons as PostgreSQL's sort order. The parity test uses a binary collation, to compare with
  DuckDB.
- **Missing SQL.** With no `GROUPING SETS`, totals are a `UNION ALL` that scans the table once per set. With no
  percentile, box plots number their rows, and the `median` and `percentile` formulas are refused.

### MotherDuck

A MotherDuck source uses the PostgreSQL connector's pools (`createPgPools()` in `server/postgres/client.ts`) against
MotherDuck's PostgreSQL endpoint, and DuckDB's dialect with the few differences its native column types need.

- **Not the MotherDuck extension** in the server's DuckDB. That engine holds everyone's data snapshots, a token there is a
  setting of the whole instance, results would use its memory, and the extension is a download at run time that must match both the
  engine's version and MotherDuck's.
- **The endpoint has no statement timeout and no cursors.** So this side cancels at the limit, closes a connection whose
  statement doesn't stop, and wraps the query in `SELECT * FROM (…) LIMIT n`, in which DuckDB refuses a write or a
  second statement. A read-only transaction is the second guard, and a read scaling token the third.
- **Sessions must be in UTC**, or a `TIMESTAMPTZ` would fall in the wrong day. `SET` is restricted there, so the zone is
  checked and a session in another one refused.
- **Tests run on a stand-in** (`server/test/fakeMotherduck.ts`): a local DuckDB behind the wire protocol. How the real
  endpoint reports types and answers a cancel shows only on an account: `server/motherduck/dialectParity.test.ts` says how to run it on one.

Rejected for live sources: copying a table into a local snapshot (only works for tables already summed down), a local
summary table (distinct counts, medians and percentiles don't roll up), a local cache of control values (can't answer
cascading filters), viewer's credentials from the browser (a second execution path and per-browser cache), and SQL from the
browser (anyone with a view link could run anything on the owner's account).
