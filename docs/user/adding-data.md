# Adding data

A report reads from one or more data sources: a file (CSV, TSV, Excel, Parquet or JSON), a Google Sheet, or a BigQuery,
PostgreSQL, ClickHouse, MySQL or Databricks table. An empty report shows a few sources to start from, and **All connectors** lists every one, with
search. Later, **Add data** in the **Data** menu opens the same list. A source that isn't set up where you run QueryCast
stays in the list and says why.

**Sample data** loads a generated sales table to experiment with, from 10,000 to 1,000,000 rows.

## Local and live sources

Data sources come in two kinds, and the kind decides how fast the report is and how fresh its data is.

- **Local sources** (files and Google Sheets) are stored on the server as a **data snapshot**. Every chart, filter and
  drill-down is answered from that copy, which takes a fraction of a second even on a million rows.
- **Live sources** (BigQuery, PostgreSQL, ClickHouse, MySQL and Databricks tables) stay where they are. Each chart asks the server, which runs the
  query in the database and caches the result. A table of any size works, but an interaction that isn't
  cached takes a second or more.

Either way, only results reach a browser, so people you share with get only
[what the report shows](sharing.md#share-links).

## Files

Choose **Files**, or drop a file anywhere on the editor. QueryCast reads:

- **CSV and TSV** (`.csv`, `.txt`, `.tsv`, `.tab`). It detects the delimiter; the first row is the header.
- **Excel workbooks** (`.xlsx`, `.xlsm`). A workbook with more than one sheet asks which sheet to use. Old `.xls`
  workbooks and password-protected ones don't open: save them as `.xlsx` first.
- **Parquet** (`.parquet`).
- **JSON** (`.json`, `.ndjson`, `.jsonl`): an array of objects, or one object per line.

QueryCast detects each field's type. Files with a million rows are fine; the person who runs the server sets how much data
one file may hold (500 MB once stored, unless they changed it).

The server keeps the file's rows as a data snapshot, so people you share the report with never need the original file.

A file is a fixed copy: it doesn't change after you add it. For data that changes, use a Google Sheet or a live source.

## Google Sheets

Choose **Google Sheets**.

- **Public sheets.** Paste the sheet's link. The sheet must be shared as "Anyone with the link" or published to the
  web. Open the tab you want in Google Sheets before copying the link: the link says which tab to load.
  The server reads the sheet, without a Google account.
- **Private sheets.** Choose **Pick from Google Drive** and sign in with Google. QueryCast can only read the files you
  pick, never the rest of your Drive. If the spreadsheet has several tabs, choose one, and optionally a range such as
  `A1:F500` (its first row is the header). This option appears only when the person who runs QueryCast has set up
  Google; see [Private Google Sheets](self-hosting.md#private-google-sheets).

A Google Sheet is a local source: its rows are stored as a data snapshot, the same as a file's. Viewers see that snapshot,
so they don't need a Google account or access to the sheet. A private sheet is read with your Google account.

## BigQuery

On a server with a [Google connection](self-hosting.md#keeping-private-sheets-up-to-date-on-the-server) set up, choose
**BigQuery**. Connect your Google account
for BigQuery if asked, then enter the table or view as `project.dataset.table`. Use **Bill queries
to a different project** when the table lives in a project you can't bill, such as a public dataset.

Queries run on the server with the Google account of the person who connected the table. Every viewer sees what that
account can read.

In the data source editor, the **BigQuery live** section sets:

- **Data freshness**: how long a cached result is reused, from 15 minutes (the default) to 24 hours. **Live (no
  cache)** runs every query fresh; only the person who connected the table can choose it.
- **Max bytes per query**: a query that would scan more than this (1 GB by default) is stopped instead of billed.
- **Refresh now**: re-reads the table's fields from BigQuery and clears cached results.

Cached results cost nothing, but the server limits how many uncached queries can run in a minute and in an hour, for
each data source and for the viewers of each share link. Someone who goes over the limit sees "Too many queries right
now. Please wait a moment and try again."

## PostgreSQL

On a server with a [credentials key](self-hosting.md#postgresql-sources) set, choose **PostgreSQL**. Enter the host, port, database, user and password, or paste a connection URL, then pick a
table or view. The connection is saved on the server for your next table; its password is never sent back to a browser.

Queries run on the server as the database user you entered, so every viewer sees what that user can read. Use a user
that can only read the tables you want to report on. QueryCast never writes to the database, and it needs PostgreSQL
16 or later.

**SSL** is **Verify certificate** by default: the connection is encrypted, and QueryCast checks that it reached your
database and not something in between. Some hosts sign their certificates themselves, so that check fails. For those,
choose **Add CA certificate** and paste or pick the PEM file your host provides. QueryCast then trusts only that
certificate authority for this connection, and still checks the host name. When you edit the connection, the saved
certificate stays until you replace or remove it.

If you can't get the CA certificate, **Encrypt only** encrypts without checking who is on the other end. Choose
**Disable** only for a database on a network you trust. A pasted connection URL sets SSL with its `sslmode`:
`?sslmode=verify-full` checks the certificate, `?sslmode=require` encrypts without the check, and `?sslmode=disable`
turns SSL off. Without one, a new connection checks the certificate and an edited one keeps its setting.

In the data source editor, the **PostgreSQL live** section sets **Data freshness**, as for BigQuery, and **Refresh
now** re-reads the table's columns and clears cached results. The same query limits apply. Columns QueryCast can't
chart, such as arrays, are left out.

## ClickHouse

On a server with a [credentials key](self-hosting.md#clickhouse-sources) set, choose **ClickHouse**. Enter the URL of the
server's HTTP interface, such as `https://clickhouse.example.com:8443`, and the database, user and password, then pick a
table or view from any database that user can read. The connection is saved on the server, as for PostgreSQL.

Every viewer sees what the user you entered can read, so use one that can only read the tables you want to report on.
QueryCast only reads, and needs ClickHouse 26.3 or later. A user limited with `readonly = 2` works. One locked to
`readonly = 1` doesn't, because that level also refuses the time and size limits QueryCast sets.

With `https://`, QueryCast checks the server's certificate. `http://` sends the password and the data unencrypted, so use
it only for a server on a network you trust.

Date-times are shown and grouped in UTC, whatever time zone their column has. Columns QueryCast can't chart, such as
arrays, maps, tuples and JSON, are left out. **Data freshness**, **Refresh now** and the query limits work as for
PostgreSQL.

## MySQL

On a server with a [credentials key](self-hosting.md#mysql-sources) set, choose **MySQL**. Enter the host, port, database,
user and password, then pick a table or view. As with PostgreSQL, the connection is saved on the server, every viewer sees
what the database user can read, and QueryCast never writes to the database. **SSL**, **Data freshness**, **Refresh now**
and the query limits work the same way too, except that you can't add a CA certificate. It needs MySQL 8.0.19 or later; MariaDB isn't supported.

- **Text matches by your database's own rules.** Most MySQL databases ignore case and accents, so `Café`, `cafe` and `CAFE`
  are one bar in a chart and one choice in a filter, where a file or another database shows three. The column's collation
  decides.
- **True and false.** MySQL stores them as numbers: QueryCast reads `BOOLEAN`, `TINYINT(1)` and `BIT(1)` columns as true
  or false, with any number but 0 as true.
- **Times** in `TIMESTAMP` columns show in UTC. `DATETIME` columns show as they are stored.
- Columns QueryCast can't chart, such as `JSON` and `BLOB`, are left out.
- `median` and `percentile` [aren't available](building-reports.md#calculated-fields). Box plots are.

## Databricks

On a server with a [credentials key](self-hosting.md#databricks-sources) set, choose **Databricks**. Enter the
workspace's host, the ID of a SQL warehouse, and the client ID and OAuth secret of a service principal, then pick a table
or view from Unity Catalog. The connection is saved on the server for your next table; its secret is never sent back to a
browser.

Queries run on your SQL warehouse as that service principal, so every viewer sees what it can read, and you pay for
the warehouse while it runs. Before you share a report:

- **Give the service principal only what reports need**: **Can use** on the warehouse, `USE CATALOG` and `USE SCHEMA`, and
  `SELECT` on the tables you want to report on. The list shows only what it can see, so this also keeps the list short.
- **Use a small serverless warehouse that stops by itself**, for example 2X-Small with auto stop after 5 or 10 minutes. A
  warehouse that takes minutes to start makes the first charts fail with "The SQL warehouse didn't start this query"
  until it is up.
- **Set Databricks's own statement timeout** (`STATEMENT_TIMEOUT`) to 120 seconds, for this warehouse with the SQL
  warehouses API or for the whole workspace in its admin settings. QueryCast cancels a query after 60 seconds, but that
  request can get lost, and Databricks's default is two days.

Data freshness decides how often the warehouse wakes up: cached results don't use it. In the data source editor, the
**Databricks live** section sets it, as for BigQuery, and **Refresh now** re-reads the table's columns and clears cached
results. The same query limits apply.

Columns QueryCast can't chart, such as arrays, maps, structs and variants, are left out. So are tables in the old
`hive_metastore`, and metric views. A result larger than 25 MB of data can't be shown: filter it, or show fewer fields.
A `TIMESTAMP` is shown in UTC; a `TIMESTAMP_NTZ` as it is stored.

## Fields

The data source editor opens after you add a file, and from **Edit fields** on any data source in the **Data** menu. For
each field you can:

- rename it, and add a description;
- set its **type**: text, number, date or boolean, or a more specific one such as currency, percent, country, city,
  latitude and longitude, URL (shown as a link in tables) or image (shown as a thumbnail);
- set its **role**: a **dimension** groups rows, a **metric** is added up (or averaged, counted, and so on);
- set how dates are written (for example `DD/MM/YYYY`; QueryCast warns when day and month could be either way round),
  whether numbers use a decimal point or a decimal comma, and a number format for every chart that uses the field.

The preview at the bottom shows the first rows as QueryCast reads them with your settings. **Refresh fields** detects
the types again and keeps your changes.

Calculated fields and parameters are covered in [Building a report](building-reports.md#calculated-fields).

## Keeping data up to date

How fresh a report's data is depends on the source:

| Source | When it updates |
| --- | --- |
| File | Never: it is the file you added. |
| Public Google Sheet | Each time the report opens: it shows the last copy at once, then loads the sheet again. **Refresh sheet** in the **Data** menu loads it on demand. |
| Private Google Sheet | On a server with a Google connection, as often as its **Data freshness** setting says. Otherwise, only when an editor chooses **Refresh sheet** in the **Data** menu. |
| BigQuery, PostgreSQL, ClickHouse, MySQL, Databricks | Queries are live; cached results are reused for the source's **Data freshness**. |

### Private sheets on a server

When the server has a Google connection, each author opens **Google connection** in the library once and connects their
Google account. The server can then read their private sheets and keep one shared data snapshot
up to date for everyone.

In the data source editor, **Keep data up to date** and **Data freshness** (15 minutes to daily, hourly by default) say
how old the snapshot may get. There is no background schedule: the first person to open the report after that time sees
the stored data straight away while the server reads the sheet again. A view link then shows the new data by itself, and
anyone with the editor open sees **New data available · Update**. Turn **Keep data up to date** off to refresh only when someone uses **Refresh now**.

When a sheet can't refresh (the Google connection expired, or the sheet was moved), the report keeps showing the last
data and editors see a notice saying which data source needs attention and why.
