# Building a report

A report is a set of pages. Each page holds widgets: charts that show data, controls that filter it, and decorations
(text, shapes, lines and images) that don't touch data.

## Pages

Page tabs run along the bottom of the editor. **+** adds a page. Double-click a tab to rename it. Right-click a tab (or
use its **⋯**) to **Hide page in view mode** or **Delete page**; deleting can be undone.

With nothing selected, the panel holds the report's settings:

- **Layout**: **Page width** (**Fixed**, centred at up to 1200 px, or **Full width**), and how viewers move between
  pages (**Tabs**, **Top**, **Left** or **Hidden**).
- **Calendar**: when the fiscal year starts, which day starts the week, and the time zone that "today" and ranges such as
  "Last 7 days" count from.
- **Named periods**: fixed date ranges with a name, such as "Promo season", for charts and date range controls to reuse.
- **Page filters** and **Report filters**: see [Saved filters](#saved-filters).
- **Theme**: Clean, Midnight, Paper, Ocean, Contrast or QueryCast.

## Adding widgets

**Add** lists every widget, grouped and searchable:

- Charts: scorecard, table, gauge, pivot table, bar, combo, waterfall, line, area, pie, funnel, treemap, histogram,
  box plot, scatter, heatmap, filled map and bubble map.
- **Controls**: dropdown, multi-select, fixed-size list, date range, input box, slider, checkbox and parameter control.
- **Text & shapes**: text, rectangle, ellipse, line, arrow, divider and image. You can also paste an image.

You can also drag a field from the **Data** menu onto the page: a date makes a line chart, a number metric a scorecard,
and anything else a bar chart.

Drag a widget to move it and drag its edges to resize it. Right-click a widget for **Copy**, **Paste**, **Duplicate**,
**Copy style** and **Paste style**, **Lock**, **Group** (select several with Shift-click first) and **Delete**.
Decorations can also be brought forward or sent back; charts and controls always sit above them.

## The panel

Select a chart to edit it in the panel. The **Data** tab says what it shows:

- **Data source**, then a **dimension** (what to group by, such as Region or Date by month) and one or more **metrics**
  (what to add up, such as Sum of Revenue). Choose **Record count** to count rows. Each metric's **⋯** renames it and
  sets its number format.
- **Breakdown dimension** (bar, line, area and histogram charts; **Subgroup** on a treemap) splits each category or bin
  into one series per value: revenue by month, one line per region. **Top values** keeps the largest ones, and **Group
  the rest as Others** adds them up into one more series.
- **Optional metrics**: extra metrics viewers can switch on from the chart.
- **Sort & limit**: the order, and how many categories, rows or slices to show.
- **Widget date range**, **Comparison**, **Drill down**, **Filters** and **Interactions**: covered below.

The **Style** tab sets the title, legend, data labels, axes, number format and options that depend on the chart, for
example stacked or horizontal bars, trend lines and reference lines on bar and line charts, a sparkline on a
scorecard, and a totals row, heatmap colours and conditional formatting on a table.

### Running totals, shares and changes

On a table, bar, line, area or combo chart, open a metric's **⋯** in the **Data** tab and choose **Show as**.
Choose **Normal** to return to the original values.

- **Running total** adds each group's value to the ones before it. For year-to-date sales, filter to the year and
  sort the months from earliest to latest.
- **Percent of total** divides each value by the sum of all the filtered groups, including those beyond the row or
  category limit. If you show the top five products, their shares can add up to less than 100%.
- **Difference from previous** subtracts the preceding value. **Percent change from previous** divides that difference
  by the absolute value of the preceding value. The first row has no change. Division by zero gives a blank.

Filters and drill-down apply first. The sort uses the original values, with dimensions breaking ties. A new table
sort recalculates the rows. Pages continue where the last page ended. On a chart with a breakdown, running totals and
changes run along each series, including **Others**, and a share is of every filtered category and breakdown value, so a
stacked bar shows its category's share of the total. A running total keeps its value through a date or category with no
data, and a change compares with the previous one that has data. A calculation with no value, such as the first change,
stays blank on a chart, even when missing data is treated as zero.

Each comparison period calculates independently before matching rows. On a chart, the earlier period's running total
follows its own dates; along other categories, a category that the earlier period doesn't have is blank, as in a table.
Running totals and changes compare periods only when you sort by a dimension, such as the date: sorted by a metric, each
period would put its rows in a different order, so the comparison pauses. Without a sort, a table or chart whose first
dimension isn't a date sorts by its first metric, so it pauses too. Sorting by a comparison column keeps the sort behind
it and reorders the finished results.
The table's totals row uses the original aggregate over all filtered records for a running total, shows a share as 100%,
or blank when the groups add up to zero, and leaves changes from the previous row blank.

Both percentage calculations default to **Percent**. A number format you set on the metric overrides that default.

### Number formats

A number format is **Auto**, **Compact** (1.2K), **Integer** (1,235), **2 decimals** (1,234.57), **Percent** (12.3%) or
**Currency** with a currency code. You can set one in three places, and the most specific wins:

1. on a metric, from its **⋯** in the **Data** tab;
2. on a field, in the data source editor, for every chart that uses it;
3. on the chart, under **Numbers** in the **Style** tab.

A count never takes its field's format.

## Calculated fields

A calculated field is a field defined by a formula instead of read from the data. Create one from **New calculated
field** under a data source in the **Data** menu, or at the bottom of any field picker. Give it a name and a formula:

```text
[Revenue] - [Cost]
if([Country] = "Australia", "Domestic", "International")
safeDivide(sum([Revenue]), sum([Units]))
```

- Refer to fields by name in square brackets, `[Field name]`, and to [parameters](#parameters) as `[@Name]`. The formula
  box suggests field, parameter and function names as you type.
- Text goes in quotes: `"Australia"` or `'Australia'`. Use `true`, `false` and `null` as they are.
- Operators: `+ - * / %`, comparisons `= != < <= > >=`, `and`, `or`, `not`, and `in (…)` / `not in (…)`. Dividing by
  zero gives an empty value.
- A formula that returns a number becomes a metric; anything else becomes a dimension.

A formula with an aggregate function (`sum`, `avg`, `countIf` and so on) is **aggregated**: it is worked out per group,
so `safeDivide(sum([Revenue]), sum([Units]))` gives the revenue per unit of each region, not a sum of per-row ratios.
Aggregated formulas must return a number and can only be used as metrics.

Functions:

| Kind | Functions |
| --- | --- |
| Logic | `if(condition, value, [condition, value, …], [otherwise])`, `CASE WHEN … THEN … ELSE … END`, `isNull`, `isEmpty`, `nullIf`, `coalesce` |
| Numbers | `abs`, `round(x, [digits])`, `floor`, `ceil`, `power`, `sqrt`, `ln`, `log10`, `safeDivide`, `greatest`, `least` |
| Text | `lower`, `upper`, `trim`, `length`, `concat`, `substring(text, start, [length])`, `left`, `right`, `replace`, `contains`, `startsWith`, `endsWith`, `regexMatch`, `regexExtract(text, pattern, [group])` |
| Dates | `year`, `quarter`, `month`, `week`, `day`, `dayOfWeek`, `dateTrunc(date, "month")`, `dateAdd(date, 7, "day")`, `dateDiff(start, end, "day")`, `today()`, `now()` |
| Conversion | `number`, `text`, `date` |
| Aggregates | `sum`, `avg`, `min`, `max`, `count([x])`, `countDistinct`, `countIf(condition)`, `sumIf(x, condition)`, `avgIf(x, condition)`, `median`, `percentile(x, 0.9)` |

Date units include `"year"`, `"quarter"`, `"month"`, `"week"`, `"day"`, `"hour"`, `"minute"` and `"second"`. A calculated
field's formula can't be changed once it is added; add a new field instead.

### Parameters

A parameter is a named value on a data source (a number, text or true/false) that formulas read as `[@Name]`. Add one
under **Parameters** in the data source editor, with a default and, if you like, a list or range of allowed values.
A **parameter control** lets viewers change it, for example to try a different discount rate. Its value is never saved.

## Dates and comparison periods

Charts on a data source with a date field have a **Widget date range**: All time, a preset such as **Last 28 days** or
**This quarter**, a named period, or fixed dates. A [date range control](#controls) on the same data source takes over
from it.

**Comparison** shows each value next to the same metric for an earlier period:

- **Previous period**: the period just before. A whole month compares with the month before, March 1–15 with February
  1–15, and other ranges with the same number of days just before.
- **Previous year to date**: the same dates a year earlier.
- **Previous full year**: the whole year (or fiscal year) before the one the period starts in.

Scorecards show the change under the value (as a percentage, an amount or both; turn on **Lower is better** for costs).
Tables add change columns, and line, bar and area charts draw the earlier period as a faded or dashed series. A
comparison needs a period with a start and an end: with **All time** it waits until a date range is set.

## Drill down

Turn on **Drill down** in a chart's **Data** tab and add levels, such as Region › Country, or **Year › Quarter › Month
› Day** for a date. Viewers then turn on **Drill** in the chart's header and click a value to go one level deeper, or
right-click a value and choose **Drill into**. The trail under the title goes back up.

## Controls

A control filters every widget on its data source, on every page. Choose its field in the panel and, under **Default
value**, what it starts at when the report opens. With **Cascading options** (on by default), dropdowns and lists offer
only the values the other filters leave.

**Show on every page** turns a control into a report control: it appears at the same spot on every page, so viewers can
change it wherever they are. You can hide it on pages where it doesn't fit.

Every control except a parameter control has a **URL name** that presets it from a link, such as `?region=EMEA`. See
[Links with filters](sharing.md#links-with-filters).

## Cross-filtering

Click a bar, bin, box, slice, row or point and every other widget on the same data source filters to that value or range.
Ctrl-, ⌘- or Shift-click picks several on categorical charts. Click it again, press Esc, or use the filter bar to clear
it. Turn off **Cross-filtering** under **Interactions** for a chart that shouldn't filter others. Scorecards and gauges
never cross-filter.
People opening a view link can't filter by a histogram bin. They still see what the chart draws, including the smallest
and largest values and a box plot's outliers, which are real values from the data.

The filter bar above the page lists every filter that controls and clicks have applied; **Clear all** removes them.
None of them are saved into the report.

## Saved filters

A saved filter is a named set of conditions, such as "Exclude internal orders", that always applies. Create one from
**Create filter…** in the report settings, and attach it to the whole report (**Report filters**), one page (**Page
filters**) or one widget (**Filters** in its **Data** tab). Each filter either includes or excludes the rows that match
all or any of its conditions.

## Narrow screens

You lay a page out once, at full width. On narrower windows and phones, QueryCast reflows it: charts take the full
width, scorecards and controls pair up, and on a phone everything stacks in reading order. Shapes and lines are hidden
there; text and images stay. **Tablet** and **Mobile** above the page preview the reflowed layout.
