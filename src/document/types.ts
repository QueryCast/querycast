import type { DatePresetId, DateRange } from "../query/calendar";

// Plain JSON-serialisable document types (no class instances, Dates, or Maps).
// Bump Report.version and add a migration in serialize.ts for breaking changes.

export type FieldType = "text" | "number" | "date" | "boolean";
export type FieldRole = "dimension" | "metric";

export type GeoSemantic = "country" | "region" | "city" | "latlong";
export type FieldSemantic = "currency" | "percent" | "latitude" | "longitude" | GeoSemantic | "url" | "image";

export type NumberFormat = "auto" | "compact" | "integer" | "decimal2" | "percent" | "currency";

export type NumberFormatSettings = {
  numberFormat?: NumberFormat;
  currency?: string;
};

export type Field = NumberFormatSettings & {
  /** Stable id; physical fields use it as the typed table column name. */
  id: string;
  sourceName: string;
  name: string;
  type: FieldType;
  role: FieldRole;
  semantic?: FieldSemantic;
  description?: string;
  typeOverridden?: boolean;
  dateFormat?: string;
  dateFormatAmbiguous?: boolean;
  decimalSeparator?: "." | ",";
  formula?: string;
  defaultAgg?: Aggregation;
  /** Source DB column type (e.g. BigQuery DATE vs DATETIME vs TIMESTAMP, which cannot be compared directly). */
  nativeType?: string;
};

export type SheetRef = {
  id: string;
  published: boolean;
  private?: boolean;
  /** Sheets API sheetId; private sheets are fetched by this id, never by tab title. */
  gid?: string;
  range?: string;
  tabName?: string;
};

/** Server-stored Parquet copy of a source's rows; `hash` is its sha256 blob key. */
export type DataSnapshot = {
  hash: string;
  rowCount: number;
  createdAt: string;
};

export type ParameterType = "number" | "text" | "boolean";

export type ParameterValue = Exclude<ScalarValue, null>;

export type ParameterAllowed =
  | { kind: "list"; values: ParameterValue[] }
  | { kind: "range"; min: number; max: number; step?: number };

/** Referenced in formulas as `[@<id>]`. */
export type Parameter = {
  id: string;
  name: string;
  type: ParameterType;
  defaultValue: ParameterValue;
  allowed?: ParameterAllowed;
};

export type BigQueryTableRef = {
  projectId: string;
  datasetId: string;
  tableId: string;
  billingProjectId?: string;
  location?: string;
};

/** A table or view in the database of the server-side connection the source is bound to. */
export type PostgresTableRef = {
  schema: string;
  table: string;
};

/** A table or view on a server-side connection, for every live source without a reference of its own above. */
export type LiveTableRef = {
  /** Only on a database that has them. */
  catalog?: string;
  schema: string;
  table: string;
};

/** The server's own check too. Any other text is a valid quoted name. */
export const isLiveTableName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 255 && !value.includes("\0");

export type DataSource = {
  id: string;
  name: string;
  /** What a row is and what to watch for, in the author's words. AI tools read it too. */
  description?: string;
  /** "csv" is any file added from disk (CSV, TSV, Excel, Parquet or JSON); the name predates the other formats. */
  kind: "csv" | "sheets" | "bigquery" | "postgres" | "clickhouse" | "mysql";
  fileName: string;
  rowCount?: number;
  fields: Field[];
  sheet?: SheetRef;
  /** The sheet of an Excel workbook this source reads, by name; absent reads the first visible sheet. */
  workbookSheet?: string;
  bigquery?: BigQueryTableRef;
  postgres?: PostgresTableRef;
  liveTable?: LiveTableRef;
  snapshot?: DataSnapshot;
  parameters?: Parameter[];
};

export const LIVE_SOURCE_KINDS = ["bigquery", "postgres", "clickhouse", "mysql"] as const satisfies readonly DataSource["kind"][];
export type LiveSourceKind = (typeof LIVE_SOURCE_KINDS)[number];

export const isLiveSource = (ds: Pick<DataSource, "kind"> | undefined): boolean => ds !== undefined && (LIVE_SOURCE_KINDS as readonly string[]).includes(ds.kind);

export type Granularity = "year" | "quarter" | "month" | "week" | "day" | "fiscalYear" | "fiscalQuarter" | "fiscalPeriod";

export type DimensionRef = {
  fieldId: string;
  granularity?: Granularity;
  /** This chart's name for the field. Display only: never part of a query. */
  label?: string;
};

export type Aggregation = "sum" | "avg" | "min" | "max" | "count" | "count_distinct";

export type MetricCalculation = "runningTotal" | "percentOfTotal" | "difference" | "percentChange";

export type MetricRef = NumberFormatSettings & {
  fieldId: string;
  /** Omitted for aggregated calculated fields, which carry their own aggregation. */
  agg?: Aggregation;
  showAs?: MetricCalculation;
  label?: string;
};

export type ScalarValue = string | number | boolean | null;

export type NumericRange = { from: number; to: number; toExclusive?: boolean };

export type FilterClause =
  | { kind: "in"; dimension: DimensionRef; values: ScalarValue[] }
  | { kind: "range"; dimension: DimensionRef; from?: string | number; to?: string | number; toExclusive?: boolean }
  | { kind: "contains"; dimension: DimensionRef; text: string };

export type FilterConditionOp =
  | "equals"
  | "contains"
  | "startsWith"
  | "regex"
  | "isNull"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between";

export type FilterCondition = {
  fieldId: string;
  op: FilterConditionOp;
  values?: ScalarValue[];
  value?: string | number;
  to?: string | number;
};

export type SavedFilter = {
  id: string;
  name: string;
  dataSourceId: string;
  mode: "include" | "exclude";
  match: "all" | "any";
  conditions: FilterCondition[];
};

export type SortSpec = {
  /** Result column alias: "d0".."dN" or "m0".."mN". */
  column: string;
  dir: "asc" | "desc";
};

export type QuerySpec = {
  dimensions: DimensionRef[];
  metrics: MetricRef[];
  filters: FilterClause[];
  sort: SortSpec[];
  /** On a chart with a breakdown, limits categories (d0), not category x breakdown pairs. */
  limit?: number;
  breakdownLimit?: number;
  breakdownOthers?: boolean;
  /** Trailing dimensions treated as pivot columns; absent = 0. */
  pivotColumns?: number;
  columnLimit?: number;
};

export type ChartType =
  | "scorecard"
  | "table"
  | "bar"
  | "line"
  | "pie"
  | "funnel"
  | "treemap"
  | "waterfall"
  | "gauge"
  | "heatmap"
  | "pivot"
  | "filledMap"
  | "bubbleMap"
  | "area"
  | "combo"
  | "scatter"
  | "histogram"
  | "boxplot";
export type ControlType = "dropdown" | "multiselect" | "daterange" | "fixedlist" | "input" | "slider" | "checkbox" | "parameter";
export type WidgetType = ChartType | ControlType;

export type WidgetLayout = { x: number; y: number; w: number; h: number };

export type TablePageSize = 10 | 25 | 50 | 100;

export type PieLabelPosition = "outside" | "inside";

export type WidgetStyle = NumberFormatSettings & {
  title?: string;
  showTitle?: boolean;
  showLegend?: boolean;
  showLabels?: boolean;
  horizontal?: boolean;
  stacked?: boolean;
  smooth?: boolean;
  area?: boolean;
  donut?: boolean;
  pieLabelPosition?: PieLabelPosition;
  pieLegendTable?: boolean;
  showTotals?: boolean;
  conditionalFormatting?: ConditionalFormatRule[];
  heatmaps?: ColumnHeatmap[];
  pageSize?: TablePageSize;
  color?: string;
  deltaDisplay?: DeltaDisplay;
  lowerIsBetter?: boolean;
  showSparkline?: boolean;
  comparisonDisplay?: TableComparisonDisplay;
  waterfallTotal?: boolean;
  gaugeDisplay?: GaugeDisplay;
  gaugeMin?: number;
  gaugeMax?: number;
  gaugeTarget?: number;
  gaugeBands?: GaugeBand[];
  heatmapScale?: HeatmapScale;
  mapScope?: string;
  pivotRowTotals?: boolean;
  pivotColumnTotals?: boolean;
  /** A subtotal row for each group of row dimension values. Absent = on. */
  pivotSubtotals?: boolean;
  /** How many row dimensions' groups are open when the report opens. Absent = all of them. */
  pivotExpandLevels?: number;
  legendPosition?: LegendPosition;
  logScale?: boolean;
  missingData?: MissingDataPolicy;
  trendLine?: TrendLine;
  percentStacked?: boolean;
  comboSeries?: ComboSeries[];
  referenceLines?: ReferenceLine[];
  periodAnnotations?: PeriodAnnotations;
  axisMin?: number;
  axisMax?: number;
  /** Combo's right axis or scatter's X axis. */
  axisMin2?: number;
  axisMax2?: number;
  histogramBinCount?: number;
  histogramBinWidth?: number;
  histogramDisplay?: HistogramDisplay;
  boxplotOutliers?: boolean;
};

export type HistogramDisplay = "stacked" | "overlaid";

export type ComboSeries = { type?: "bar" | "line"; axis?: "left" | "right" };
export type ReferenceLineKind = "constant" | "average" | "median" | "min" | "max" | "percentile";
export type ReferenceLine = {
  kind: ReferenceLineKind;
  value?: number;
  metric?: number;
  label?: string;
  color?: ColorRef;
  dashed?: boolean;
};

export type PeriodAnnotations = "all" | string[];

export type LegendPosition = "top" | "bottom" | "left" | "right";
export type MissingDataPolicy = "gap" | "zero" | "connect";
export type TrendLineKind = "linear" | "exponential" | "polynomial" | "movingAverage";
export type TrendLine = { kind: TrendLineKind; period?: number };

export type GaugeDisplay = "gauge" | "bullet";
export type GaugeBand = { to: number; color: ColorRef };
export type HeatmapScale = "sequential" | "diverging";

export type DeltaDisplay = "percent" | "absolute" | "both";
export type TableComparisonDisplay = "percent" | "previousAndPercent" | "deltaAndPercent";
/** previousYear = same dates 12 months earlier; previousFullYear = full preceding fiscal year. */
export type ComparisonMode = "previousPeriod" | "previousYear" | "previousFullYear";

export type DrillConfig = {
  hierarchy: DimensionRef[];
};

export type NamedPeriod = {
  id: string;
  name: string;
  from: string;
  to: string;
};

export type RelativeDateRange = { kind: "relative"; preset: Exclude<DatePresetId, "all"> };

export type NamedDateRange = { kind: "named"; periodId: string };

export type WidgetDateRange = ({ kind: "fixed" } & DateRange) | RelativeDateRange | NamedDateRange;

export type DataWidget = {
  id: string;
  type: WidgetType;
  dataSourceId: string;
  layout: WidgetLayout;
  query: QuerySpec;
  style: WidgetStyle;
  drill?: DrillConfig;
  crossFilter?: boolean;
  cascadeOptions?: boolean;
  /** Filtering controls only. Absent means all widgets on the data source; present means only those widget ids. */
  targetWidgetIds?: string[];
  dateRangeDimension?: string;
  dateRange?: WidgetDateRange;
  comparison?: ComparisonMode;
  defaultFilter?: FilterClause;
  defaultDateRange?: RelativeDateRange | NamedDateRange;
  urlName?: string;
  filterIds?: string[];
  parameterId?: string;
  optionalMetrics?: MetricRef[];
  locked?: true;
  groupId?: string;
  /** Stored on one page but rendered on every page via placeReportControls (never grouped). */
  reportControl?: true;
  hiddenPageIds?: string[];
  pageLayouts?: Record<string, WidgetLayout>;
};

export type DecorationKind = "text" | "image" | "shape" | "line";

/** Theme token, "palette:N", or "#rgb"/"#rrggbb" (resolved via colors.ts). */
export type ColorRef = string;

export type NumericFormatCondition =
  | { op: "empty" }
  | { op: "gt" | "gte" | "lt" | "lte" | "eq"; value: number | null }
  | { op: "between"; value: number | null; end: number | null };

export type TextFormatCondition =
  | { op: "empty" }
  | { op: "equals" | "contains" | "startsWith"; value: string };

export type ConditionalFormatRule = {
  target: "cell" | "row";
  occurrence?: number;
  background?: ColorRef;
  text?: ColorRef;
} & (
  | { kind: "metric"; field: Pick<MetricRef, "fieldId" | "agg">; condition: NumericFormatCondition }
  | { kind: "dimension"; field: DimensionRef; condition: TextFormatCondition }
);

export type ColumnHeatmap = {
  field: Pick<MetricRef, "fieldId" | "agg">;
  occurrence?: number;
  low: ColorRef;
  mid?: ColorRef;
  high: ColorRef;
  midValue?: number;
};

export type ShapeForm ="rectangle" | "ellipse";
export type ShapeContent = {
  form: ShapeForm;
  fill: ColorRef;
  border: ColorRef;
  borderWidth: number;
  radius: number;
};

export type LineForm = "line" | "arrow";
export type LineContent = {
  form: LineForm;
  color: ColorRef;
  width: number;
};

export type TextAlign = "left" | "center" | "right";
export type HeadingLevel = 1 | 2 | 3;

export type TextRun = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  href?: string;
};

export type TextBlock =
  | { type: "paragraph"; align?: TextAlign; runs: TextRun[] }
  | { type: "heading"; level: HeadingLevel; align?: TextAlign; runs: TextRun[] }
  | { type: "listItem"; align?: TextAlign; runs: TextRun[] };

export type TextContent = {
  blocks: TextBlock[];
  color?: ColorRef;
  background?: ColorRef;
};

export type ImageFit = "fit" | "fill" | "stretch";
export type ImageContent = {
  fit: ImageFit;
  alt: string;
} & (
  | { fileId: string; src?: never }
  | { src: string; fileId?: never }
);

/** Discriminated from DataWidget by `kind` (data widgets have `type`). */
export type DecorationWidget = {
  id: string;
  kind: DecorationKind;
  layout: WidgetLayout;
  z?: number;
  locked?: true;
  groupId?: string;
  text?: TextContent;
  shape?: ShapeContent;
  line?: LineContent;
  image?: ImageContent;
};

export type Widget = DataWidget | DecorationWidget;

export type Page = {
  id: string;
  name: string;
  widgets: Widget[];
  filterIds?: string[];
  hidden?: true;
};

export type Theme = {
  id: string;
  name: string;
  background: string;
  surface: string;
  border: string;
  text: string;
  mutedText: string;
  accent: string;
  positive: string;
  negative: string;
  warning: string;
  palette: string[];
  fontFamily: string;
  radius: number;
};

export type PageWidth = "fixed" | "full";

export type PageNavigation = "tabs" | "top" | "left" | "hidden";

export type ReportLayout = { width: PageWidth; navigation?: PageNavigation };

export type Report = {
  version: 3;
  id: string;
  name: string;
  dataSources: DataSource[];
  pages: Page[];
  theme: Theme;
  layout?: ReportLayout;
  calendar?: Partial<CalendarSettings>;
  filters?: SavedFilter[];
  filterIds?: string[];
  namedPeriods?: NamedPeriod[];
};

export type WeekStart = "monday" | "sunday" | "saturday";

export type CalendarSettings = {
  /** 1-12; a fiscal year is named by the calendar year it ends in. */
  fiscalYearStartMonth: number;
  weekStart: WeekStart;
  timeZone: string;
};

/** Runtime filter entry (unsaved). Keys: control widget id or "xf:<widgetId>" for cross-filters. */
export type ActiveFilter = {
  dataSourceId: string;
  sourceWidgetId: string;
  targetWidgetIds?: readonly string[];
} & (
  | { clause: FilterClause; clauses?: never }
  | { clause?: never; clauses: [FilterClause, ...FilterClause[]] }
);
export type FilterState = Record<string, ActiveFilter>;

export type DrillState = Record<string, ScalarValue[]>;

/** Present key overrides saved sort, even when []. */
export type TableSortState = Record<string, SortSpec[]>;

export type ParameterState = Record<string, ScalarValue>;

/** Ordered keys: "m<i>" (own) and "o<i>" (optional). */
export type MetricChoiceState = Record<string, string[]>;
