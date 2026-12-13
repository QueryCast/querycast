<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/wordmark-dark.svg">
    <img src="public/wordmark.svg" alt="QueryCast" height="56">
  </picture>
</p>

<p align="center">Open-source reports and dashboards from files, Google Sheets, BigQuery and PostgreSQL.<br>
Start in your browser, or run one server to share reports with other people.</p>

<p align="center"><a href="#get-started">Get started</a> · <a href="docs/user/getting-started.md">User guide</a> · <a href="docs/user/self-hosting.md">Self-host</a> · <a href="CONTRIBUTING.md">Contribute</a></p>

![Sample shop report showing sales totals, weekly revenue and a breakdown by category](docs/user/images/sample-report.png)

## Get started

**Docker.** Try a server on this machine, without sign-in:

```sh
docker run --rm -p 127.0.0.1:8080:8080 -v querycast-data:/data -e QUERYCAST_AUTH=none ghcr.io/querycast/querycast
```

**Download.** Get the executable for Linux, macOS or Windows from the
[latest release](https://github.com/querycast/querycast/releases/latest) and run it.

Then open [localhost on port 8080](http://127.0.0.1:8080), select **Try a sample report**, switch to **View** and
select a category to see how it affects weekly revenue. Before anyone else uses your server, turn on sign-in and
backups with the [self-hosting guide](docs/user/self-hosting.md).

**From source.** With [Bun](https://bun.sh/) and [Node.js 24](https://nodejs.org/) installed, run the static app:

```sh
bun install --frozen-lockfile
bun run dev
```

The static app keeps reports and imported files in this browser. Export a copy before clearing site data.
To host it, run `bun run build` and serve `dist/`. To run the server from source, see
[Self-hosting](docs/user/self-hosting.md#from-source).

## What you can build

- [Connect a source](docs/user/adding-data.md). Drop in CSV, Excel, JSON or Parquet files, pick a sheet,
  or connect a database table through the server.
- [Design a report](docs/user/building-reports.md). Arrange charts, tables, maps and filters across pages.
  Compare periods, drill into a category and preview the layout on a phone.
- [Share your work](docs/user/sharing.md). Export a portable copy, send a read-only link or invite an editor.
  Links require a server with sign-in enabled.

## Data sources

| Source | Kind | Static app | Server |
| --- | --- | --- | --- |
| CSV, Excel, JSON, Parquet | Local | ✓ | ✓ |
| Google Sheets, public | Local | ✓ | ✓ |
| Google Sheets, private | Local | With a Google client ID and API key in the build | With a [Google client](docs/user/self-hosting.md#private-google-sheets); the server can keep them up to date |
| BigQuery | Live | — | With a [Google connection](docs/user/adding-data.md#bigquery) |
| PostgreSQL 16+ | Live | — | With a [credentials key](docs/user/self-hosting.md#postgresql-sources) |

Local sources load into DuckDB in your browser, so filtering a chart queries that copy. Live sources stay where
they are. The server queries them and caches the results. With a share link, viewers receive the underlying file
or sheet data, including rows a chart hides. [Read about sharing data](docs/user/sharing.md#share-links) before
sending a link.

## Community and licensing

[Get help](SUPPORT.md) · [Report a security issue privately](SECURITY.md) · [Development guide](docs/operations/00_development.md) · [Architecture](docs/internals/01_architecture.md)

QueryCast core is open source under the [Apache License 2.0](LICENSE). You can use it commercially,
including for hosting. Enterprise code belongs under `ee/` and has [separate commercial terms](ee/LICENSE).
See [Licensing](LICENSING.md) and [Third-party notices](THIRD_PARTY_NOTICES.md).
