# Sharing

Sharing needs a server with sign-in turned on (`QUERYCAST_AUTH=accounts`; see [Self-hosting](self-hosting.md#signing-in)).
Without it, send a report as a file instead: **Export** → **Report with data**, which the other person opens with
**Import** on their own server.

## Workspaces

Reports belong to a workspace:

- **Shared workspace** (the usual self-hosted setup): everyone who can sign in edits the same library of reports, and
  any of them can share, rename or delete a report.
- **Personal workspaces** (hosted servers): each person has a library of their own that nobody else sees. Share links
  are the only way to let someone else in.

Whichever you use, share links reach people outside the workspace, one report at a time.

## Share links

**Share** in the top bar opens the share dialog. A report can have several share links, each with a label, so you can
cut one audience off without affecting the others.

![The share dialog with a view link and an edit link](images/share-dialog.webp)

- A **view link** opens the report read-only, with no sign-in. Viewers can use controls, cross-filter, drill and switch
  optional metrics, but can't change the report.
- An **edit link** asks people to sign in, then opens the report in the editor. They can edit it and add data, but not
  rename, delete or share it. Each person who joins is listed under the link, where you can **Remove** them.

Give each link a **Label** (such as "Board pack") and, if you like, an **Expires** date, after which it stops working.
**Reset link** replaces a link's address, so the old one stops working; **Revoke** removes it. Revoking or resetting an
edit link also removes the people who joined through it.

Anyone with a view link can see and download what the report shows, and nothing more: the server answers each chart and
control, and the file or sheet behind them stays on the server. Check these before you share:

- A table that shows every row lets viewers page through every row and download them as a CSV. A very long
  download is cut off, and QueryCast says so when it is.
- Viewers can use every control, drill-down and optional metric the report offers, including on hidden pages. The names
  of fields no chart uses are visible to someone who looks for them, but their values aren't. So are the names of the
  BigQuery, PostgreSQL, ClickHouse, MySQL or MotherDuck tables the report reads, with their projects, datasets or schemas.

People who join through an edit link can see all of the report's data.

## Links with filters

Every control except a parameter control has a **URL name** (in its panel), and a link can set controls when it opens:
`?region=EMEA` sets the control named `region` to EMEA. The address bar follows along as you change controls, so it
always holds the current selection.

**Copy link with current filters**, in view mode and next to each view link in the share dialog, copies a link that opens
with the controls as you have set them now. Values a click selected (cross-filters) and drill-downs aren't included.

What you can put in a link depends on the control:

| Control | Example |
| --- | --- |
| Dropdown | `?region=EMEA` |
| Multi-select, fixed-size list | `?region=EMEA,APAC` |
| Date range | `?date=last28`, `?date=thisQuarter`, `?date=2025-01-01..2025-03-31` or `?date=2025-01-01..` |
| Slider | `?units=10..50` |
| Input box | `?product=desk` |
| Checkbox | `?returned=true` |

A link only presets what the viewer sees. It never limits what they can see: they can change any control afterwards.

## Embedding a report

A view link can be shown inside another website, such as an intranet page or a wiki. Click **Embed** next to the link,
turn on **Allow embedding on other websites**, pick a width and height, and **Copy embed code**. Paste the `<iframe>`
into the other site. Use this code rather than the link's own address, which other sites can't show.

Embedded, the report has no top bar. Page tabs, any active filters and a link that opens the full report in a new tab,
with the controls as the viewer set them, sit in one bar at the bottom. Controls, cross-filters and drill work as on the
link's own page, and the report reflows to the frame's width. [Links with filters](#links-with-filters) work too: add
`?region=EMEA` to the frame's `src`.

The server decides which websites may embed reports at all, and embedding is off until its operator lists them (see
[Self-hosting](self-hosting.md#embedding-view-links)); the dialog says which sites they are. Turning embedding off, or
resetting or revoking the link, stops it showing on those sites the next time their page loads.

An embedded report is as open as its link: anyone who can see the page it's on can open the report and
see and download [what it shows](#share-links).

## Copies

- **Duplicate**, in the library, copies a report in place as "*name* (copy)".
- **Save a copy** puts a report someone shared with you through an edit link into your own library as "Copy of *name*",
  with its data. It is yours from then on: it keeps its data whatever happens to the original. Find it in the editor's
  top bar, or in the **⋯** menu of the report under **Shared with me**.

## When two people edit at once

If someone else (or you, in another tab) changes a report you have open, their change appears within a few seconds and
your own edits stay. QueryCast asks only when you both changed the same thing, and says what it was: **Keep mine** and
**Use theirs** settle just that, and **Save as copy** keeps your version as a new report. In the rare case where the two
versions can't be combined, the choices are **Save as copy** and **Reload**, which discards your unsaved changes.
