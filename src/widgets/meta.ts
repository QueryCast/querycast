// `CHART_META[type]` is the one place that answers "can this chart type do X": read it instead of switching on the type.
import type { Aggregation, ChartType, ControlType, DecorationWidget, Field, GeoSemantic, WidgetType } from "../document/types";
import type { IconName } from "../components/ui/Icon";

// A step is about 24 px across on the fixed-width page and exactly 24 px down; a widget `h` rows tall is `24h - 12` px.
export const GRID_COLS = 48;
export const GRID_ROW_HEIGHT = 12;
export const GRID_MARGIN = 12;

type RowLimit =
  /** `whenEmpty`: what the query uses when the box is empty (the heatmap's 20 values per axis); absent = no limit. */
  | { label: string; appliedBy: "query"; defaultValue?: number; whenEmpty?: number }
  | { label: string; appliedBy: "renderer"; defaultValue: number; min: number };

export type ChartMeta = {
  label: string;
  icon: IconName;
  hint: string;
  size: { w: number; h: number };
  min: { w: number; h: number };
  /** Includes the breakdown dimension (dimensions[1]) when `breakdown` is set. */
  maxDimensions: number;
  /** The second dimension is a breakdown: it splits each category into one series per value. */
  breakdown: boolean;
  maxMetrics: number;
  dimensionLabel: string;
  metricLabel: string;
  /** Which query slots must be filled before the widget can run (otherwise it shows a setup hint). */
  requiredSlots: "metric" | "dimension" | "dimension-and-metric" | "dimension-or-metric";
  /** Click target described in the Data tab, or null when the chart cannot cross-filter. */
  crossFilterTarget: string | null;
  comparison: boolean;
  /** Drawn with ECharts, so it has chart style options and preloads the ECharts chunk. */
  echarts: boolean;
  /** Reflowed layout: compact widgets keep one height; medium and narrow are [min, max] heights in grid rows. */
  responsive: {
    kind: "compact" | "block";
    medium: readonly [number, number];
    narrow: readonly [number, number];
  };
  /** The Data tab's limit control: applied in SQL ("query") or by the renderer after the query ("renderer"); null hides it. */
  rowLimit: RowLimit | null;
  defaultStyle: { showTitle: boolean; showLegend: boolean; showLabels?: boolean };
  autoLegend: boolean;
  /** On insert, reads field cardinalities (distinct value counts) to pick its default dimension. */
  usesCardinality: boolean;
  /** Labels of the dimension slots in order, when they differ ("X axis", "Y axis"); the rest use `dimensionLabel`. */
  dimensionSlotLabels?: readonly string[];
  metricSlotLabels?: readonly string[];
  /** A click on an element filters by both dimensions at once (one cross-filter entry with two clauses). */
  cellFilter?: boolean;
  /** A click on an element filters by a numeric range on dimensions[0] (histogram bins). */
  rangeFilter?: boolean;
  /** Index of a dimension slot that must be a non-aggregated numeric field (e.g. histogram value, box plot value). */
  numericDimension?: number;
  /**
   * Its dimension places values on a map, so it must be a geo field of one of these kinds: a filled map draws areas
   * (country or region), a bubble map points (any of the four).
   */
  geoDimension?: readonly GeoSemantic[];
  /** `false` when it offers no drill down (pivot tables and maps). */
  drill?: false;
  /** Fewest dimensions it can query with (the heatmap needs both axes); absent = what `requiredSlots` says. */
  minDimensions?: number;
  /** Fewest metrics it can query with (a scatter needs X and Y); absent = what `requiredSlots` says. */
  minMetrics?: number;
  /** Has the Style tab's Chart options section: legend position, and on value axes a log scale and trend line. */
  chartOptions?: true;
  valueAxes?: true;
  categorySeries?: true;
  /** Maximum sort levels the Data tab offers; absent = unlimited (tables and pivots). Ignored when `rowLimit` is null. */
  maxSorts?: number;
  /** `false` when it has no legend to toggle (a scale or a single series), so the Style tab hides the Legend switch. */
  legend?: false;
  /** `false` when it draws its own value text (the gauge's centre value) or none (maps), so Data labels is hidden. */
  dataLabels?: false;
  /** Viewers can switch between this chart's metrics and its `optionalMetrics` at runtime. */
  optionalMetrics?: true;
};

export const CHART_META = {
  scorecard: {
    label: "Scorecard",
    icon: "scorecard",
    hint: "A single number",
    size: { w: 12, h: 6 },
    min: { w: 6, h: 4 },
    maxDimensions: 0,
    maxMetrics: 1,
    dimensionLabel: "Dimension",
    metricLabel: "Metric",
    breakdown: false,
    requiredSlots: "metric",
    crossFilterTarget: null,
    comparison: true,
    echarts: false,
  responsive: { kind: "compact", medium: [4, 9], narrow: [6, 8] },
    rowLimit: null,
    defaultStyle: { showTitle: false, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
    optionalMetrics: true,
  },
  table: {
    label: "Table",
    icon: "table",
    hint: "Rows and columns",
    size: { w: 24, h: 15 },
    min: { w: 8, h: 6 },
    maxDimensions: 10,
    maxMetrics: 10,
    dimensionLabel: "Dimensions",
    metricLabel: "Metrics",
    breakdown: false,
    requiredSlots: "dimension-or-metric",
    crossFilterTarget: "a row",
    comparison: true,
    echarts: false,
  responsive: { kind: "block", medium: [15, 36], narrow: [18, 27] },
    rowLimit: { label: "Row limit", appliedBy: "query", defaultValue: 500 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
    optionalMetrics: true,
  },
  bar: {
    label: "Bar chart",
    icon: "bar",
    hint: "Compare categories",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 2,
    maxMetrics: 6,
    dimensionLabel: "Dimension",
    metricLabel: "Metrics",
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bar",
    comparison: true,
    echarts: true,
    chartOptions: true,
    valueAxes: true,
    categorySeries: true,
  responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query", defaultValue: 10 },
    maxSorts: 2,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: true,
    optionalMetrics: true,
  },
  line: {
    label: "Line chart",
    icon: "line",
    hint: "Trends over time",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 2,
    maxMetrics: 6,
    dimensionLabel: "Dimension",
    metricLabel: "Metrics",
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a point",
    comparison: true,
    echarts: true,
    chartOptions: true,
    valueAxes: true,
    categorySeries: true,
  responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query" },
    maxSorts: 2,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: false,
    optionalMetrics: true,
  },
  area: {
    label: "Area chart",
    icon: "area",
    hint: "Totals and shares over time",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 2,
    maxMetrics: 6,
    dimensionLabel: "Dimension",
    metricLabel: "Metrics",
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a point",
    comparison: true,
    echarts: true,
    chartOptions: true,
    valueAxes: true,
    categorySeries: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query" },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: false,
    maxSorts: 2,
    optionalMetrics: true,
  },
  combo: {
    label: "Combo chart",
    icon: "combo",
    hint: "Bars and lines on two axes",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 1,
    maxMetrics: 6,
    dimensionLabel: "Dimension",
    metricLabel: "Metrics",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bar or point",
    comparison: false,
    echarts: true,
    chartOptions: true,
    valueAxes: true,
    categorySeries: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query", defaultValue: 12 },
    defaultStyle: { showTitle: true, showLegend: true },
    autoLegend: true,
    usesCardinality: true,
    maxSorts: 2,
    optionalMetrics: true,
  },
  pie: {
    label: "Pie chart",
    icon: "pie",
    hint: "Share of a total",
    size: { w: 16, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 1,
    maxMetrics: 1,
    dimensionLabel: "Dimension",
    metricLabel: "Metric",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a slice",
    comparison: false,
    echarts: true,
    chartOptions: true,
  responsive: { kind: "block", medium: [12, 27], narrow: [15, 21] },
    rowLimit: { label: "Max slices", appliedBy: "renderer", defaultValue: 10, min: 2 },
    maxSorts: 2,
    defaultStyle: { showTitle: true, showLegend: true },
    autoLegend: false,
    usesCardinality: true,
    optionalMetrics: true,
  },
  scatter: {
    label: "Scatter chart",
    icon: "scatter",
    hint: "How two metrics relate",
    size: { w: 24, h: 15 },
    min: { w: 10, h: 7 },
    maxDimensions: 2,
    maxMetrics: 3,
    dimensionLabel: "Dimensions",
    dimensionSlotLabels: ["Point", "Colour"],
    metricLabel: "Metrics",
    metricSlotLabels: ["X axis", "Y axis", "Bubble size"],
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a point",
    comparison: false,
    echarts: true,
    chartOptions: true,
    valueAxes: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [13, 24] },
    rowLimit: { label: "Point limit", appliedBy: "query", defaultValue: 500 },
    // The legend only appears once a colour dimension splits the points into groups.
    defaultStyle: { showTitle: true, showLegend: true },
    autoLegend: false,
    usesCardinality: false,
    minMetrics: 2,
    drill: false,
    maxSorts: 2,
  },
  funnel: {
    label: "Funnel",
    icon: "funnel",
    hint: "Stages of a process",
    size: { w: 16, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 1,
    maxMetrics: 1,
    dimensionLabel: "Stage",
    metricLabel: "Metric",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a stage",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Max stages", appliedBy: "query", defaultValue: 10 },
    maxSorts: 2,
    // A funnel without its values and conversion percentages is just a shape, so it starts with labels on.
    defaultStyle: { showTitle: true, showLegend: false, showLabels: true },
    autoLegend: false,
    usesCardinality: true,
    legend: false,
  },
  treemap: {
    label: "Treemap",
    icon: "treemap",
    hint: "Share across many categories",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 2,
    maxMetrics: 1,
    dimensionLabel: "Group",
    dimensionSlotLabels: ["Group", "Subgroup"],
    metricLabel: "Size",
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a tile",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Group limit", appliedBy: "query", defaultValue: 20 },
    maxSorts: 2,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
    legend: false,
  },
  waterfall: {
    label: "Waterfall",
    icon: "waterfall",
    hint: "How a total builds up",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 1,
    maxMetrics: 1,
    dimensionLabel: "Dimension",
    metricLabel: "Change",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bar",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Bar limit", appliedBy: "query", defaultValue: 12 },
    maxSorts: 1,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
    legend: false,
  },
  gauge: {
    label: "Gauge",
    icon: "gauge",
    hint: "Progress towards a target",
    size: { w: 12, h: 11 },
    min: { w: 6, h: 6 },
    maxDimensions: 0,
    maxMetrics: 2,
    dimensionLabel: "Dimension",
    metricLabel: "Metrics",
    metricSlotLabels: ["Value", "Target"],
    breakdown: false,
    requiredSlots: "metric",
    crossFilterTarget: null,
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [9, 18], narrow: [10, 15] },
    rowLimit: null,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
    legend: false,
    dataLabels: false,
  },
  heatmap: {
    label: "Heatmap",
    icon: "heatmap",
    hint: "Patterns across two dimensions",
    size: { w: 24, h: 15 },
    min: { w: 10, h: 7 },
    maxDimensions: 2,
    maxMetrics: 1,
    dimensionLabel: "Dimensions",
    dimensionSlotLabels: ["X axis", "Y axis"],
    metricLabel: "Colour",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a cell",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [15, 24] },
    rowLimit: { label: "X axis values", appliedBy: "query", defaultValue: 20, whenEmpty: 20 },
    maxSorts: 2,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
    cellFilter: true,
    minDimensions: 2,
    // Its colour key is a scale, switched by the Heatmap section's "Colour key" (saved as `showLegend`).
    legend: false,
  },
  pivot: {
    label: "Pivot table",
    icon: "pivot",
    hint: "Rows by columns with totals",
    size: { w: 28, h: 17 },
    min: { w: 10, h: 7 },
    maxDimensions: 9,
    maxMetrics: 4,
    dimensionLabel: "Row dimensions",
    metricLabel: "Metrics",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a row",
    comparison: false,
    echarts: false,
    responsive: { kind: "block", medium: [15, 36], narrow: [18, 27] },
    rowLimit: { label: "Row limit", appliedBy: "query", defaultValue: 500 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
    drill: false,
  },
  filledMap: {
    label: "Filled map",
    icon: "map",
    hint: "Countries or regions by value",
    size: { w: 24, h: 15 },
    min: { w: 10, h: 7 },
    maxDimensions: 1,
    maxMetrics: 1,
    dimensionLabel: "Location",
    metricLabel: "Colour",
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "an area",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [13, 24] },
    rowLimit: { label: "Location limit", appliedBy: "query", defaultValue: 500 },
    maxSorts: 1,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
    geoDimension: ["country", "region"],
    drill: false,
    legend: false,
    dataLabels: false,
  },
  bubbleMap: {
    label: "Bubble map",
    icon: "geo",
    hint: "Places sized by value",
    size: { w: 24, h: 15 },
    min: { w: 10, h: 7 },
    maxDimensions: 1,
    maxMetrics: 2,
    dimensionLabel: "Location",
    metricLabel: "Metrics",
    metricSlotLabels: ["Size", "Colour"],
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bubble",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [13, 24] },
    rowLimit: { label: "Location limit", appliedBy: "query", defaultValue: 500 },
    maxSorts: 1,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
    geoDimension: ["country", "region", "city", "latlong"],
    drill: false,
    legend: false,
    dataLabels: false,
  },
  histogram: {
    label: "Histogram",
    icon: "histogram",
    hint: "Distribution of a number",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 2,
    maxMetrics: 0,
    dimensionLabel: "Value",
    dimensionSlotLabels: ["Value", "Breakdown dimension"],
    metricLabel: "Metric",
    breakdown: true,
    requiredSlots: "dimension",
    numericDimension: 0,
    crossFilterTarget: "a bin",
    rangeFilter: true,
    comparison: false,
    echarts: true,
    chartOptions: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: null,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: false,
    drill: false,
  },
  boxplot: {
    label: "Box plot",
    icon: "boxplot",
    hint: "Quartiles and outliers by group",
    size: { w: 24, h: 14 },
    min: { w: 8, h: 6 },
    maxDimensions: 2,
    minDimensions: 2,
    maxMetrics: 0,
    dimensionLabel: "Dimensions",
    dimensionSlotLabels: ["Category", "Value"],
    metricLabel: "Metric",
    breakdown: false,
    requiredSlots: "dimension",
    numericDimension: 1,
    crossFilterTarget: "a box",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query", defaultValue: 12 },
    maxSorts: 1,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
    drill: false,
    legend: false,
    dataLabels: false,
  },
} satisfies Record<ChartType, ChartMeta>;

export const CHART_TYPES = Object.keys(CHART_META).filter(isChartType);

/** A chart type's facts typed as `ChartMeta`, so optional facts (slot labels, `cellFilter`) read as possibly absent. */
export const chartMeta = (type: ChartType): ChartMeta => CHART_META[type];

export type CategorySeriesChartType = { [K in ChartType]: (typeof CHART_META)[K] extends { categorySeries: true } ? K : never }[ChartType];

export const hasCategorySeries = (type: WidgetType): type is CategorySeriesChartType => isChartType(type) && chartMeta(type).categorySeries === true;

export const supportsMetricCalculations = (type: WidgetType): boolean => type === "table" || hasCategorySeries(type);

export type ControlMeta = { label: string; icon: IconName; hint: string; size: { w: number; h: number }; min: { w: number; h: number } };

export const CONTROL_TYPES_LIST: ControlType[] = ["dropdown", "multiselect", "daterange", "fixedlist", "input", "slider", "checkbox", "parameter"];

export const REPORT_CONTROL_TYPES: readonly ControlType[] = CONTROL_TYPES_LIST.filter((t) => t !== "fixedlist");

export const canBeReportControl = (type: WidgetType): boolean => (REPORT_CONTROL_TYPES as readonly string[]).includes(type);

export const isFilteringControl = (type: WidgetType): boolean => !isChartType(type) && type !== "parameter";

const isOptionListControl = (type: WidgetType): boolean =>
  type === "dropdown" || type === "multiselect" || type === "fixedlist";

export const canReceiveControlFilter = (type: WidgetType): boolean => isChartType(type) || isOptionListControl(type);

/** Controls are compact: 3 grid rows (60px) is enough for a label and the field. */
export const CONTROL_META: Record<ControlType, ControlMeta> = {
  dropdown: { label: "Dropdown", icon: "dropdown", hint: "Pick one value", size: { w: 12, h: 3 }, min: { w: 6, h: 3 } },
  multiselect: { label: "Multi-select", icon: "multiselect", hint: "Pick several values", size: { w: 12, h: 3 }, min: { w: 6, h: 3 } },
  fixedlist: { label: "Fixed-size list", icon: "multiselect", hint: "Always-open list", size: { w: 12, h: 11 }, min: { w: 10, h: 7 } },
  daterange: { label: "Date range", icon: "date", hint: "Filter by period", size: { w: 18, h: 3 }, min: { w: 8, h: 3 } },
  input: { label: "Input box", icon: "inputBox", hint: "Text contains", size: { w: 12, h: 3 }, min: { w: 6, h: 3 } },
  slider: { label: "Slider", icon: "slider", hint: "Numeric range", size: { w: 12, h: 3 }, min: { w: 6, h: 3 } },
  checkbox: { label: "Checkbox", icon: "checkbox", hint: "True / false", size: { w: 8, h: 3 }, min: { w: 4, h: 3 } },
  parameter: { label: "Parameter control", icon: "sliders", hint: "Adjust a parameter", size: { w: 12, h: 3 }, min: { w: 6, h: 3 } },
};

export const supportsBreakdown = (type: string): boolean => isChartType(type) && CHART_META[type].breakdown;

export const pieMaxSlices = (limit: number | undefined): number =>
  Math.max(CHART_META.pie.rowLimit.min, limit ?? CHART_META.pie.rowLimit.defaultValue);

export function widgetTypeLabel(type: WidgetType): string {
  return isChartType(type) ? CHART_META[type].label : CONTROL_META[type].label;
}

export function widgetIcon(type: WidgetType): IconName {
  return isChartType(type) ? CHART_META[type].icon : CONTROL_META[type].icon;
}

export const DECORATION_LABEL: Record<DecorationWidget["kind"], string> = { text: "Text", image: "Image", shape: "Shape", line: "Line" };
export const DECORATION_ICON: Record<DecorationWidget["kind"], IconName> = { text: "text", image: "image", shape: "rectangle", line: "lineTool" };

export function minSizeFor(type: WidgetType): { w: number; h: number } {
  return isChartType(type) ? CHART_META[type].min : CONTROL_META[type].min;
}

export function isChartType(type: string): type is ChartType {
  return Object.hasOwn(CHART_META, type);
}

/** Drawn on a canvas, so it has no text of its own for screen readers. */
export const isDrawnChart = (type: string): boolean => isChartType(type) && CHART_META[type].echarts;

export const AGGREGATION_LABELS: Record<Aggregation, string> = {
  sum: "Sum",
  avg: "Average",
  min: "Min",
  max: "Max",
  count: "Count",
  count_distinct: "Count distinct",
};

export const AGGREGATION_SHORT: Record<Aggregation, string> = {
  sum: "Sum",
  avg: "Average",
  min: "Min",
  max: "Max",
  count: "Count",
  count_distinct: "Distinct",
};

// Dates are left out on purpose.
export function allowedAggregations(field: Field | null): Aggregation[] {
  if (!field) return ["count"];
  if (field.type === "number") return ["sum", "avg", "min", "max", "count", "count_distinct"];
  return ["count", "count_distinct"];
}

export function defaultAggregation(field: Field): Aggregation {
  const allowed = allowedAggregations(field);
  if (field.defaultAgg && allowed.includes(field.defaultAgg)) return field.defaultAgg;
  return field.type === "number" ? "sum" : "count_distinct";
}
