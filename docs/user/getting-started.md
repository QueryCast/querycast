# Getting started

QueryCast is a report builder. You connect a data source, place charts and controls on pages, and share the result.
This guide covers using QueryCast. To run a server for other people, see [Self-hosting](self-hosting.md).

- **Getting started** (this page): the two ways to run QueryCast, the report library, and edit and view mode.
- [Adding data](adding-data.md): files, Google Sheets, BigQuery and PostgreSQL, and keeping data up to date.
- [Building a report](building-reports.md): pages, charts, the panel, formulas, comparisons, controls and filters.
- [Sharing](sharing.md): share links, workspaces, links with filters, and saving a copy.

## In the browser or on a server

QueryCast runs in two ways. Both have the same editor.

|  | In the browser (static app) | On a server |
| --- | --- | --- |
| Where reports are kept | This browser only | The server, in a workspace |
| CSV files | Stay in your browser; nothing is uploaded | Stored on the server as a data snapshot |
| Google Sheets | Public sheets, and private ones if the build is set up for Google | The same, plus private sheets the server keeps up to date |
| BigQuery | Not available | Available when the server has a Google connection |
| PostgreSQL | Not available | Available when the server has a credentials key |
| Sharing | Export a report file and send it | Share links, sign-in, and "Shared with me" |

In the static app, reports live in this browser's storage. Clearing the site's data, or opening QueryCast in another
browser, leaves them behind. Use **Export** to keep a copy or move a report.

## Explore a sample report

In an empty library, choose **Try a sample report**. Switch to **View** and select a tile under
**Revenue by category**. The totals and weekly chart update for that category. Switch to **Edit** and
select a chart to see its fields. The orders are fictional, and you can edit or delete the report like any other.

## The report library

The library is the first page you see. It lists your reports, the most recently edited first. **New report** creates an
empty report and opens it. Each report's **⋯** menu has **Rename**, **Duplicate** and **Delete**.

On a server with sign-in, reports that someone shared with you through an edit link appear under **Shared with me**.

## Editing and viewing

A report opens in edit mode. The **Edit** / **View** switch in the top bar changes modes. View mode shows the report the
way viewers see it, and adds `#view` to the address.

![The editor: the canvas with charts and controls, and the panel for the selected chart](images/editor.png)

In edit mode (shortcuts use ⌘ instead of Ctrl on a Mac):

- **Data** (top left, Ctrl+\\) lists your data sources and their fields.
- **Add** places a chart, control, text box, shape or image.
- The **panel** on the right edits whatever is selected. With nothing selected, it holds the report's settings. Ctrl+.
  hides and shows it.
- Page tabs run along the bottom.

There is no Save button: every change is saved as you make it. On a server, the status next to the report name says
**Saved**, **Saving…** or **Offline: changes kept on this device**. **Undo** and **Redo** in the top bar (Ctrl+Z and
Ctrl+Shift+Z) step back and forward through your changes.

Filters you apply, drill-downs and table sorting in view mode are yours alone. They are never saved into the report.

## Export and import

**Export** downloads the report:

- **Report file** (`.json`): the layout and charts, without data. Opening it asks for each CSV file again.
- **Report with data** (`.zip`): the report with its data snapshots and images. People editing through an edit link
  can export only the report file.

**Import** opens a `.json` or `.zip` as a new report in your library. It never replaces an existing report.

## Restore an earlier version

On a server, open **Version history** from the editor. Choose **Preview** to inspect an earlier version
in another tab. Return to the editor and choose **Restore** to make that version current for everyone.
The server keeps the version you replaced, so you can restore it again if needed.

## Print or download results

In view mode, choose **Print** to print all visible pages or save a PDF through your browser.
For the results of one chart or table, use **Download data as CSV** on that widget. If the download
reaches a source's row limit, narrow the results with a filter and download again.
