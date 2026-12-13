# Document model

The report document is `Report` in `src/document/types.ts`. Serialisation, validation and migrations are in
`src/document/serialize.ts`.

## Versions and migrations

A report carries a `version`. Opening an older report runs each migration in order up to `CURRENT_VERSION`. Bump the
version only for a change old readers would get wrong; an optional field that old reports simply lack needs no bump.
Validation rejects what the editor could never produce (unknown chart types, out-of-range limits), so an imported or
hand-edited file can't put the editor into a state it can't show.

## Widgets are a union

`Widget` is a discriminated union of **data widgets** (charts and controls, which have a `dataSourceId` and a query) and
**decorations** (text, images, shapes and lines, which have neither). Code that walks every widget on a page (filter
scoping, interaction sync, layout, undo) narrows the type before reading `dataSourceId` or `query`. The alternative, an
empty data source on decorations, would make every query path check for a fake source.

## Layers

Background decorations (shapes and lines) sit in their own layer that may overlap anything and always draws behind data
widgets. Data widgets never overlap each other. Hit-testing favours data widgets: a click on a chart drawn over a
rectangle selects the chart. On medium and narrow layouts, background decorations are hidden while text and images reflow
like other widgets.

## What the document never holds

- **SQL.** Queries are built from the document at run time, so a planner change applies to every saved report.
- **Runtime state.** Active filters, drill paths, parameter values and optional-metric choices live in the UI store.
  Controls can store a default value so a reopened report starts from the same state.
- **Anything the server trusts.** Sheet ids, BigQuery and PostgreSQL tables, connections and credentials the server acts on live in server-side
  bindings. See [06_google-credentials.md](06_google-credentials.md).
- **Images, on a server.** Saved to a server, images move out of the JSON into the blob store. Local export keeps them
  embedded so a report file stays self-contained.
