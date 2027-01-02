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
- **Named periods**: fixed date ranges or single dates with a name, such as "Promo season" or "Launch day", for charts, date range controls and time-series annotations to reuse.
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
- **Optional metrics** let viewers switch on extra metrics. While a table shows a custom selection,
  clicking a header sorts just that selection, even in edit mode. Reset the metrics to return to the saved sort.
- **Sort & limit**: the order, and how many categories, rows or slices to show.
- **Widget date range**, **Comparison**, **Drill down**, **Filters** and **Interactions**: covered below.

The **Style** tab sets the title, legend, data labels, axes, number format and options that depend on the chart, for
example stacked or horizontal bars, trend lines, reference lines and named period annotations on time-series charts, a sparkline on a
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
  zero gives an empty value, and so does any other result that isn't a finite number, or its `text`.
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

Date units include `"year"`, `"quarter"`, `"month"`, `"week"`, `"day"`, `"hour"`, `"minute"` and `"second"`.
`dateDiff` counts the unit boundaries between two dates, so Sunday to Monday is one week.
`regexMatch` and `regexExtract` patterns use RE2 syntax, PostgreSQL's own on PostgreSQL tables, or ICU's on
MySQL tables. On SQL Server tables they need SQL Server 2025 or Azure SQL.

Functions give the same answer whichever kind of data source a report uses:

- `round` rounds halves away from zero, so `round(2.5)` is 3. With digits given as a number or a parameter, it rounds
  x × 10^digits: `round(2.675, 2)` is 2.68, but `round(1.005, 2)` is 1, because 1.005 × 100 works out just below 100.5
  in a computer's arithmetic. Past 22 digits, it rounds to 22.
- `text` writes whole numbers without a decimal point: `text(300)` is `300`.
- A negative `substring` start counts from the end: `substring("EMEA", -2)` is `EA`.
- `regexExtract` gives an empty value when it extracts nothing: the pattern doesn't match, matches empty text, or its
  group takes no part in the match.
- On PostgreSQL tables, arithmetic on `numeric` and whole-number columns uses the same floating-point numbers as other
  sources, so a long decimal, or a whole number past 2^53 (about 9 × 10^15), can lose its last digits. The column
  itself, and its `text`, stay exact. `round` with digits given as
  a number or a parameter does the same on PostgreSQL and BigQuery tables, so a stored 1.005 rounds to 1, as above.

Some things still differ. On a local source, `power`, `sqrt`, `ln` and `log10` of a value they can't take, such as
`power(0, -1)` or `ln(0)`, give an empty value. On PostgreSQL tables they stop the chart with an error, as `sqrt`, `ln`
and `log10` do on BigQuery tables; so does a `power` result too large or too small to hold. On PostgreSQL tables,
`text` writes numbers from 10^15 up to 10^16 with an exponent, such as `1.5e+15`, and `%` works in decimals, so
`1 % 0.001` is 0 where a local source gives 0.0009999999999999792. ClickHouse tables work as local sources do here,
except that `%` loses digits when the first number is many times the second: past about 10^15 times, none are right.

When the digits of `round` come from a field, each source rounds its own way, so `round(2.675, [digits])` can be 2.67
on a local source and 2.68 on PostgreSQL. With digits, `round` works on x × 10^digits, so a result with more than about
15 significant figures can be off in its last digit, as in 4.183550000000001 for `round(4.18355, 15)`. Where
x × 10^digits passes about 10^308, the result is empty, or stops the chart on PostgreSQL tables.

On PostgreSQL tables, a negative `substring` start that comes from a field is a position before the first character.
When the start is a negative number written in the formula and the length comes from an aggregate such as `count()`,
a negative length stops the chart with an error.
On BigQuery tables, a start of 0, or one that counts back past the first character, starts at the first character, so
`substring("EMEA", 0, 2)` is `EM` where other sources give `E`.

On ClickHouse tables, a `regexExtract` pattern must be written in the formula or come from a parameter, not from a field.
A stored NaN makes a sum, an average or a `max` empty. On ClickHouse tables `min` and `max` leave it out instead, though
before ClickHouse 26.8 they can also be empty.

On MySQL tables:

- `median` and `percentile` aren't available: MySQL has no function for them.
- Comparing text follows the column's collation, which usually ignores case and accents. So `[Region] = "emea"`,
  `contains`, `startsWith` and `endsWith` can match `EMEA`, and `countDistinct` counts `Café` and `cafe` once. `regexMatch`
  and `regexExtract` always mind the case.
- A `power` that has no answer, or any number too large to hold, stops the chart with an error. `sqrt`, `ln` and `log10`
  give an empty value, as on a local source.
- `text` writes numbers from 10^15 up to 10^16 with an exponent, as on PostgreSQL, and small ones without, so it gives
  `0.0000001` where a local source gives `1e-07`.
- `round` with digits from a field can give 2.68 for 2.675, as on PostgreSQL. Where the number, or x × 10^digits, passes
  10^48, `round` gives a wrong one.
- `left` and `right` give empty text for a negative length that comes from a field. `substring` does for a start of 0
  that comes from a field, and for a negative length unless the start is a negative number written in the formula.
- The group of `regexExtract` has to be a number written in the formula, from 0 to 99.

On SQL Server tables:

- `median` and `percentile` aren't available: SQL Server has no function for them that works on a group.
- Comparing text follows the column's collation, which usually ignores case, and `=` ignores spaces at the end. So
  `[Region] = "emea"`, `contains`, `startsWith` and `endsWith` can match `EMEA`, and `countDistinct` counts them once.
  `regexMatch` and `regexExtract` always mind the case.
- A formula can't combine or compare text columns that have different collations.
- A number too large to hold, or a date before year 1 or after 9999, stops the chart with an error. So does a `power`
  that has no answer when its exponent comes from a field.
- `%` works in decimals, to 18 places, as on PostgreSQL, and numbers from 10^20 up stop the chart with an error.
- A length for `left`, `right` or `substring` that comes from a field gives an empty value where it is negative, unless
  the `substring` start is a negative number written in the formula. A negative `substring` start from a field is a
  position before the first character.
- `date` also reads text such as `20240102` and `Jan 2 2024`, which a local source leaves empty.
- `text` can write a number with 17 digits, such as `0.33333333333333331`, where a local source gives `0.3333333333333333`, and
  numbers from 10^15 up may have an exponent or not.

`date` reads text the way each source's database does. Only plain dates and times, such as `2024-01-31` or
`2024-01-31 09:30:00`, read the same everywhere.

A calculated field's formula can't be changed once it is added; add a new field instead.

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
