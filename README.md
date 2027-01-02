<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/wordmark-dark.svg">
    <img src="public/wordmark.svg" alt="QueryCast" height="56">
  </picture>
</p>

<p align="center">An open-source alternative to Google’s Data Studio.<br>
Build interactive reports and dashboards from your files, spreadsheets and databases,<br>
and share a link anyone can explore. Run it on your own machine or server.</p>

<p align="center"><a href="https://querycast.app">Website</a> · <a href="#get-started">Get started</a> · <a href="docs/user/getting-started.md">User guide</a> · <a href="docs/user/self-hosting.md">Self-host</a> · <a href="CONTRIBUTING.md">Contribute</a></p>

![Sample shop report showing sales totals, weekly revenue and a breakdown by category](docs/user/images/sample-report.png)

## Get started

**Docker.** Try a server on this machine, without sign-in:

```sh
docker run --rm -p 127.0.0.1:8080:8080 -v querycast-data:/data -e QUERYCAST_AUTH=none ghcr.io/querycast/querycast
```

**Download.** Get the executable for Linux, macOS or Windows from the
[latest release](https://github.com/querycast/querycast/releases/latest). On Linux or macOS, make it executable, then
run it, using the name of the file you downloaded:

```sh
chmod +x querycast-linux-x64
./querycast-linux-x64
```

Then open [localhost on port 8080](http://127.0.0.1:8080), select **Try a sample report**, switch to **View** and
select a category to see how it affects weekly revenue. Before anyone else uses your server, turn on sign-in and
backups with the [self-hosting guide](docs/user/self-hosting.md), which has a
[Docker Compose example](docs/user/self-hosting.md#docker-compose).

**From source.** With [Bun](https://bun.sh/) and [Node.js 26](https://nodejs.org/) installed:

```sh
bun install --frozen-lockfile
bun run build
bun run server
```

See [Self-hosting](docs/user/self-hosting.md#from-source) for its settings.

## What you can build

- [Connect a source](docs/user/adding-data.md). Drop in CSV, Excel, JSON or Parquet files, pick a sheet,
  or connect a database table through the server.
- [Design a report](docs/user/building-reports.md). Arrange charts, tables, maps and filters across pages.
  Compare periods, drill into a category and preview the layout on a phone.
- [Share your work](docs/user/sharing.md). Export a portable copy, send a read-only link or invite an editor.
  Links require a server with sign-in enabled.

## Data sources

| Source | Kind | Needs |
| --- | --- | --- |
| CSV, Excel, JSON, Parquet | Local | Nothing |
| Google Sheets, public | Local | Nothing |
| Google Sheets, private | Local | A [Google client](docs/user/self-hosting.md#private-google-sheets); the server can keep them up to date |
| BigQuery | Live | A [Google connection](docs/user/adding-data.md#bigquery) |
| PostgreSQL 16+ | Live | A [credentials key](docs/user/self-hosting.md#postgresql-sources) |
| ClickHouse 26.3+ | Live | A [credentials key](docs/user/self-hosting.md#clickhouse-sources) |
| MySQL 8.0.19+ | Live | A [credentials key](docs/user/self-hosting.md#mysql-sources) |
| SQL Server 2022+ and Azure SQL | Live | A [credentials key](docs/user/self-hosting.md#sql-server-sources) |

The server stores a copy of local sources and answers every chart and filter from it with DuckDB. Live sources stay
where they are: the server queries them and caches the results. Either way a view link shows people the report without
handing over the file, sheet or table behind it. [Read about sharing data](docs/user/sharing.md#share-links) before
sending a link.

## Community and licensing

[Get help](SUPPORT.md) · [Report a security issue privately](SECURITY.md) · [Development guide](docs/operations/00_development.md) · [Architecture](docs/internals/01_architecture.md)

QueryCast core is open source under the [Apache License 2.0](LICENSE). You can use it commercially,
including for hosting. Enterprise code belongs under `ee/` and has [separate commercial terms](ee/LICENSE).
See [Licensing](LICENSING.md) and [Third-party notices](THIRD_PARTY_NOTICES.md).
