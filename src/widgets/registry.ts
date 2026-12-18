import type { ComponentType } from "react";
import type { WidgetType } from "../document/types";
import { BarRenderer, LineRenderer, PieRenderer, ScorecardRenderer, TableRenderer } from "./charts";
import { AreaRenderer } from "./charts/AreaRenderer";
import { ComboRenderer } from "./charts/ComboRenderer";
import { buildBoxplotModel } from "./charts/boxplot";
import { buildScatterModel } from "./charts/scatter";
import { buildFunnelModel } from "./charts/funnel";
import { GeoMapRenderer } from "./charts/GeoMapRenderer";
import { buildGaugeModel } from "./charts/gauge";
import { buildHeatmapModel } from "./charts/heatmapChart";
import { buildHistogramModel } from "./charts/histogram";
import { createModelRenderer } from "./charts/ModelRenderer";
import { PivotRenderer } from "./charts/PivotRenderer";
import { buildTreemapModel } from "./charts/treemap";
import { buildWaterfallModel } from "./charts/waterfall";
import type { ChartRendererProps } from "./types";

export const RENDERERS: Partial<Record<WidgetType, ComponentType<ChartRendererProps>>> = {
  scorecard: ScorecardRenderer,
  table: TableRenderer,
  bar: BarRenderer,
  line: LineRenderer,
  area: AreaRenderer,
  combo: ComboRenderer,
  scatter: createModelRenderer(buildScatterModel, "ScatterRenderer"),
  pie: PieRenderer,
  funnel: createModelRenderer(buildFunnelModel, "FunnelRenderer"),
  treemap: createModelRenderer(buildTreemapModel, "TreemapRenderer"),
  waterfall: createModelRenderer(buildWaterfallModel, "WaterfallRenderer"),
  gauge: createModelRenderer(buildGaugeModel, "GaugeRenderer"),
  heatmap: createModelRenderer(buildHeatmapModel, "HeatmapRenderer"),
  pivot: PivotRenderer,
  filledMap: GeoMapRenderer,
  bubbleMap: GeoMapRenderer,
  histogram: createModelRenderer(buildHistogramModel, "HistogramRenderer"),
  boxplot: createModelRenderer(buildBoxplotModel, "BoxplotRenderer"),
};
