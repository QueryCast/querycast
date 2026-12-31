# Widgets and layout

## Adding a chart type

Add a chart type through the seams below, not with `switch (widget.type)` branches across the app.

1. **Document type and validation** ([`types.ts`](../../src/document/types.ts),
   [`serialize.ts`](../../src/document/serialize.ts)): add the type to `ChartType` and any new optional fields to
   `WidgetStyle`. Validate every new option in `serialize.ts`, so imported or hand-edited JSON can't put the editor into
   an invalid state. Optional fields need no version bump
   ([02_document-model.md](02_document-model.md#versions-and-migrations)).
2. **Capabilities and defaults** ([`meta.ts`](../../src/widgets/meta.ts), [`defaults.ts`](../../src/widgets/defaults.ts)):
   add an entry to `CHART_META` and a default spec in `defaultSpecFor`. `CHART_META` is the only place a chart declares
   what it supports. The Data tab, `specIssue` and the add menu read it, so nothing else needs a branch.
3. **Query planning** ([`widgetQueryBundle.ts`](../../src/query/widgetQueryBundle.ts)): most charts use the shared query
   builders unchanged. A chart that needs its own query shape branches in `buildChartQueryBundle` and compiles through
   [`dialect.ts`](../../src/query/dialect.ts), so DuckDB, BigQuery and PostgreSQL run the same plan.
4. **Model and renderer** ([`charts/`](../../src/widgets/charts), [`registry.ts`](../../src/widgets/registry.ts)):
   renderers are pure presentation over `ChartRendererProps`. They never query and never read stores. Most ECharts
   charts are a pure `ChartModelBuilder` wrapped with `createModelRenderer` and registered in `RENDERERS`.
5. **Style UI and tests:** add a section to [`StyleTab.tsx`](../../src/components/panel/StyleTab.tsx) only if the chart
   has its own style controls. Test at the lowest layer that fails: model tests next to the builder, validation in
   `serialize.test.ts`, SQL for every dialect in `src/query`, and real DuckDB tests in [`src/test`](../../src/test)
   only for a new query shape. In dev mode, `#gallery-charts` renders chart fixtures for visual checks.

### Traps

- **Live sources ignore style fields they don't know.** If a new `WidgetStyle` field changes the generated SQL (as
  `showTotals` and `pageSize` do), add it to `projectWidgetForQuery` in
  [`liveProtocol.ts`](../../src/query/liveProtocol.ts). Otherwise live queries strip it and ignore unsaved edits to that
  option.
- **A chart with its own result shape needs its own table.** View data and the screen-reader summary read
  `chartData()` ([`chartData.ts`](../../src/widgets/chartData.ts)), which assumes `d0…` and `m0…` columns; a chart that
  returns anything else (histogram bins, box plot quartiles) adds a branch there built from the renderer's own parsing,
  so the table lists what the chart draws.
- **A dimension slot of raw values must be named in `rawValueSlot`** ([`histogramQuery.ts`](../../src/query/histogramQuery.ts)).
  The server lets a view link filter by any chart dimension; a slot no aggregate hides (a histogram's or box plot's
  value) would let it probe single rows.
- **Every ECharts chart renders through [`<EChart />`](../../src/widgets/charts/EChart.tsx).** ECharts loads lazily with
  tree-shaken modules, so a new series or component type must also go in the `core.use([...])` list in `loadECharts()`.
  `EChart` marks its container `data-echarts="ready"` when ECharts finishes drawing, and e2e specs wait on that. A chart
  that bypasses `<EChart />` gives them nothing to wait on.
- **Clicks carry raw values.** Pass the raw `d0` value to `onElementClick`, never a formatted label: the filter compares
  it with the data. Call `onElementContextMenu` only for real data elements. In an `<EChart />` chart, return `true` from
  `onContextMenu` only when you handled the event, so other areas keep the browser's menu.
- **Keep `option` stable.** `EChart` calls `setOption` whenever `option` changes identity. React Compiler keeps it
  stable when it is built from props; see its traps in [01_architecture.md](01_architecture.md#react-compiler).

## Responsive layout

The document stores one layout, the wide one. Everything narrower is derived at render time by `deriveLayout`
([`responsive.ts`](../../src/widgets/responsive.ts)) and never written back. Below wide, grid items are static: no drag,
resize, nudge or field drop.

- Edit mode switches to narrower layouts at smaller widths than view mode, so a laptop with the property panel open
  still edits the wide layout. Device previews ([`viewport.ts`](../../src/ui/viewport.ts)) emulate a viewer's window,
  so they use the view thresholds even in edit mode.
- Items reflow in reading order (`y`, `x`, then `id`). On narrow, every item takes the full width except consecutive
  scorecards, which pair up so a row of KPIs doesn't fill a phone screen. On medium, wide and block items take a full
  row, and runs of compact items of the same family (controls with controls, scorecards with scorecards) share rows.
  Heights clamp to each type's row bounds, except that a text box grows to fit its wrapped text.
- Below wide, background shapes and lines are hidden, and text boxes and images join the foreground grid in reading
  order ([02_document-model.md](02_document-model.md#layers)).
- On wide, [`PageView`](../../src/components/canvas/PageView.tsx) resolves drops and resizes itself
  ([`placement.ts`](../../src/widgets/placement.ts)); react-grid-layout never compacts or shuffles neighbours. Every
  gesture is one undo step.

## The react-grid-layout snap-back constraint

react-grid-layout v2 resyncs item positions only when the `layout` prop changes identity. A rejected or no-op drag
leaves the document unchanged, so the prop keeps its reference and the widget stays where it was dropped. `PageView`
passes the dropped layout for one render and clears it in an effect (`fgRevert`, `bgRevert`). Don't merge those two
renders: without the intermediate commit, the item never snaps back.

The library also owns the CSS `transform` on grid items, so live previews of widgets making way write to the separate
`translate` property. Clearing them waits one effect (`clearingShifts`), so `translate` resets in the same render the
library syncs the committed layout, with no one-frame jump. [`GridCell.tsx`](../../src/components/canvas/GridCell.tsx)
must keep forwarding the library's cloned `style`, `ref`, pointer handlers and `children` (the resize handles).
