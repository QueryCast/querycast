# QueryCast docs

## Using QueryCast

- [Getting started](user/getting-started.md): the report library, edit and view mode
- [Adding data](user/adding-data.md): files, Google Sheets, BigQuery, PostgreSQL, ClickHouse, MySQL, MotherDuck, and keeping data up to date
- [Building a report](user/building-reports.md): pages, charts, formulas, comparisons, controls and filters
- [Sharing](user/sharing.md): share links, workspaces, links with filters, and copies
- [AI tools](user/ai-tools.md): let Claude, ChatGPT and others build and edit your reports
- [Self-hosting](user/self-hosting.md): running the server for other people

## Working on QueryCast

Start with [Contributing](../CONTRIBUTING.md) and the [development runbook](operations/00_development.md).
[AGENTS.md](../AGENTS.md) covers conventions for code, pull requests and documentation.

Internal docs record decisions and their reasons, constraints that span components, and traps the source alone doesn't
explain. Most code changes don't need an internal doc change.

### Internals

- [00 · Glossary](internals/00_glossary.md)
- [01 · Architecture](internals/01_architecture.md)
- [02 · Document model](internals/02_document-model.md)
- [03 · Data sources and queries](internals/03_data-sources.md)
- [04 · Server](internals/04_server.md)
- [05 · Auth and sharing](internals/05_auth-and-sharing.md)
- [06 · Google credentials](internals/06_google-credentials.md)
- [07 · Testing](internals/07_testing.md)
- [08 · Editor UI](internals/08_editor-ui.md)
- [09 · Performance](internals/09_performance.md)
- [10 · Widgets and layout](internals/10_widgets-and-layout.md)
- [11 · AI connections](internals/11_ai-connections.md)

### Operations

- [00 · Development](operations/00_development.md)
- [01 · Releases](operations/01_release.md)
