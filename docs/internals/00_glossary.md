# Glossary

Shared vocabulary for code, UI copy and docs. Each entry says what the word means here and which words to avoid for it.
This is not a feature index.

## Report structure

**Report**:
The saved document: data sources, pages, theme and settings.
_Avoid_: Dashboard (informal only), project

**Report library**:
The reports a person can open in one place: their workspace on a server.
_Avoid_: Folder, gallery, drive

**Page**:
One canvas of a report, holding widgets.
_Avoid_: Tab, sheet

**Widget**:
Anything placed on a page.
_Avoid_: Component, element, tile

**Chart**:
A widget that shows query results (scorecard, table, bar, line, pie).
_Avoid_: Visualization, viz

**Decoration**:
A widget that shows no data: a text box, image, shape or line. Only shapes and lines are background: they sit in a layer behind data widgets and are hidden on narrower layouts. Text boxes and images reflow like other widgets there.
_Avoid_: Element, non-data element, static widget

**Control**:
A widget whose value filters other widgets on the same data source (dropdown, multi-select, date range).
_Avoid_: Filter widget, selector

**Report control**:
A control with "Show on every page" turned on: drawn on every page's canvas at its usual spot, or at the nearest free
spot where a page's own widgets take it. It can be hidden on chosen pages; its value filters every page either way, like
any control's. It is stored on the page it was added from.
_Avoid_: Global filter, report-level widget, master component, shared control

**Usual spot**:
Where a report control sits on every page where that spot is free (its `layout`). Moving it there moves it on every page.
_Avoid_: Canonical position, home position

**Group**:
Two or more widgets on a page that are selected and moved together. Grouping never resizes them as one.
_Avoid_: Frame, container, section

**Locked widget**:
A widget that cannot be dragged, resized, nudged or deleted from the keyboard until it is unlocked. It can still be
selected and edited in the panel.
_Avoid_: Pinned, frozen, static

**Data widget**:
A chart or a control: any widget that reads from a data source.
_Avoid_: Data element

## Data

**Data source**:
A table of rows a report reads from, with its list of fields.
_Avoid_: Dataset, connection, file

**Saved source**:
A data source kept once in a workspace, for every report there that uses it: its data and connection, and the name,
description and field settings a new report starts from. Listed on the Data page. In the product, "saved data".
_Avoid_: Shared dataset, template, library item

**Local source**:
A data source whose rows the server stores as a data snapshot and queries with its own DuckDB: a file (CSV, TSV, Excel,
Parquet or JSON), or a Google Sheet.
_Avoid_: Snapshot source, offline source, extract

**Live source**:
A data source queried where the data lives, through the server, which runs the shared query plan in the source's own SQL
dialect and caches results (BigQuery, PostgreSQL, ClickHouse, MySQL and MotherDuck today). Its rows never reach the browser, only query results. `isLiveSource()`.
_Avoid_: Warehouse source, remote source, direct query

**Sheet tab**:
The tab of a Google Sheet a sheet data source reads, optionally narrowed to an A1 range. Always addressed by its id, so
renaming it in Google does not break the source. Not a page.
_Avoid_: Worksheet, page

**Field**:
A named column of a data source with a type and a role.
_Avoid_: Column (in user-facing text), attribute

**Dimension**:
A field used to group rows (role), or a dimension slot of a chart.
_Avoid_: Category, group-by

**Metric**:
A field used as an aggregated value (role), or a metric slot of a chart, always paired with an aggregation.
_Avoid_: Measure, value, KPI

**Breakdown dimension**:
A chart's second dimension, which splits each category into one series per value (e.g. revenue by month, one line per
region).
_Avoid_: Series dimension, split by, group

**Reference line**:
A line across a chart at a constant value or at a statistic (average, median, min, max, percentile) of one metric's shown
values, drawn on that metric's axis with a label.
_Avoid_: Target line, goal line, threshold, benchmark

**Calculated field**:
A field defined by a formula over other fields instead of read from the data. It is either row-level (works like any field)
or aggregated (contains an aggregate, can only be used as a metric and has no aggregation of its own).
_Avoid_: Custom field, computed column, saved metric, measure

**Saved filter**:
A named, reusable set of include or exclude conditions on one data source's fields, attached to the report, a page or a
widget. It narrows every widget on its data source where it is attached. Data Studio calls it a filter property.
_Avoid_: Filter property (except when explaining the Data Studio name), static filter, chart filter

**Parameter**:
A named value on a data source (number, text or boolean, with a default and optionally a list or range of allowed
values) that formulas read as `[@Name]` and viewers change with a parameter control. Its current value is not saved.
_Avoid_: Variable, input, URL parameter

**Optional metric**:
An extra metric on a chart that viewers can switch on or swap in from the chart's metric picker. The choice is not saved.
_Avoid_: Metric toggle, alternative metric

**Totals row**:
A table's summary row showing each metric over every row that passes the table's filters, not just the rows shown.
_Avoid_: Footer, summary row, grand total row

**Formula**:
The expression that defines a calculated field, written in QueryCast's formula language.
_Avoid_: SQL, custom expression

## Time

**Widget date range**:
A date range saved on a chart that limits the rows it reads, used when no date range control applies to it.
_Avoid_: Default date filter, chart period

**Date range dimension**:
The date field a chart's widget date range applies to; defaults to the data source's first date field.
_Avoid_: Default date field

**Current period**:
The date range a chart is showing: the active date range control's value, else its widget date range.
_Avoid_: Selected range, base period

**Comparison period**:
A second date range derived from the current period whose values a chart shows alongside the current ones: either the
previous period or the same period a year earlier.
_Avoid_: Compare range, prior period, baseline

**Previous period**:
The calendar unit before the current period when the current period is a whole or to-date unit (March -> February, Mar 1-15
-> Feb 1-15, Q2 -> Q1); otherwise the same number of days immediately before it.
_Avoid_: Prior range, last period

**Comparison series**:
The comparison period's values drawn on a line or bar chart next to the current series, in a faded or dashed style.
_Avoid_: Ghost series (informal only), shadow series

**Fiscal calendar**:
A report's definition of its own years, quarters and periods when they differ from the calendar year: a fiscal year
start month (fiscal years are named by the year they end in, quarters are 3-month blocks), a week start day and a time
zone, in the report's calendar settings.
_Avoid_: Financial year settings

**Named period**:
A fixed date range saved on a report by name (e.g. "Promo season", "H1 FY26") that charts and date range controls can reference by id.
_Avoid_: Custom preset, saved date range, event window

## Sharing

**Workspace**:
The owner of reports and data snapshots on a server; people get access to it through a membership with a role. A
self-hosted server with no accounts has one default workspace.
_Avoid_: Organisation, team, tenant (in user-facing text)

**Personal workspace**:
Hosted mode (`QUERYCAST_WORKSPACES=personal`): the workspace each user's first sign-in creates, with them as its owner
and only member. Deleting the account deletes it and everything in it.
_Avoid_: Private workspace, account (for the workspace itself)

**Membership**:
What makes a user part of a workspace, with a role (owner or editor). With `QUERYCAST_AUTH=accounts` on self-host, everyone the
allow-list admits (every account when there is no allow-list) becomes an editor of the default workspace through a membership on first sign-in. With personal
workspaces, a user is the owner of their own.
_Avoid_: Seat, account (for the membership itself)

**Allow-list**:
The emails (`QUERYCAST_ALLOWED_EMAILS`) and domains (`QUERYCAST_ALLOWED_DOMAINS`) an `accounts` server lets in, self-host
and hosted alike. Only verified addresses count. Optional with password accounts only; with an identity provider and
both empty, the server refuses to start. The domain `*` lets in any verified email (open sign-up). An edit link admits one more verified account outside
the list, to that one report only, while it holds an unexpired grant (see Grant).
_Avoid_: Whitelist

**Share link**:
A URL with a secret token that opens one report with a given role: view (no account needed) or edit (the person signs in and
gets edit access to that report only). A report can have several, each with a label, so one audience can be cut off without
the others.
_Avoid_: Public link, invite

**Embed page**:
A view link's page for other websites to show in an iframe (`/e/<token>`): the report without the top bar, with page tabs
and a link to the full report in one bar at the bottom. Only sites the operator lists may frame it, and only once the
link's owner turns embedding on.
_Avoid_: Widget, embed link, iframe mode

**Grant**:
Edit access to one report for a user who opened one of its edit links while signed in. Not a membership: it reaches that
report and nothing else in its workspace, and without the owner's powers (rename, delete, duplicate in place, share links).
Outside the allow-list it is what lets the account sign in at all, and only while it is in force: once the edit link it
came through expires, it opens nothing. Removing the person, or revoking or resetting their link, removes it.
_Avoid_: Permission, collaborator, invite

**AI connection**:
An AI tool someone let act for them, by signing in from the tool or with an access token. It can do less than the person,
never more.
_Avoid_: Integration, bot, API key

**AI change**:
One save made by an AI connection. Anyone editing the report can undo it as a whole while it is listed.
_Avoid_: AI edit session, revision

**Proposal**:
An AI change to a shared or someone else's report that waits for the person whose tool made it to apply or discard it.
_Avoid_: Draft, suggestion, pending version

**Save a copy**:
Copying a report the user can open (typically one shared with them) into their own workspace as "Copy of …", with its
files and data snapshots, so it is theirs and keeps its data whatever happens to the original. Unlike Duplicate, which
copies in place and is the owner's.
_Avoid_: Fork, clone

**URL name**:
A control's name in a report link: `?region=North` presets the control whose URL name is `region`. Unique within a report.
_Avoid_: Query parameter, query key, filter param (a Parameter is something else)

**Data snapshot**:
A local source's rows as stored on the server: a Parquet file of text columns, named by its SHA-256. It is what charts
read, so nobody needs the original file.
_Avoid_: Upload, extract, cache

**Data freshness**:
How old data may get before the next view refreshes it on the server: a sheet's data snapshot
(15 minutes to daily, or manual only), or a live source's cached query results (which also offer no cache).
_Avoid_: Refresh schedule, refresh interval, sync
