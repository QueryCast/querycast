import { canBeReportControl, canReceiveControlFilter, CHART_TYPES, chartMeta, CONTROL_TYPES_LIST, isChartType, isFilteringControl, supportsMetricCalculations } from "../widgets/meta";
import { axisRangeIssue, MAX_CHART_METRICS, MAX_COMBO_SERIES, MAX_REFERENCE_LABEL, MAX_REFERENCE_LINES } from "./chartStyle";
import { isColorRef } from "./colors";
import { FIELD_SEMANTICS, MAX_DESCRIPTION_LENGTH, SEMANTIC_TYPE } from "./fieldSemantics";
import { IMAGE_FITS, isImageDataUrl, isImageFileId } from "./images";
import { isSafeHref } from "./richText";
import { isTablePageSize, TABLE_PAGE_SIZES } from "./tablePaging";
import { isMovingAveragePeriod, MOVING_AVERAGE_PERIOD_RULE } from "./trendPeriod";
import { defaultSemanticColors, defaultTheme } from "./themes";
import { DATE_PRESETS, isIsoDate } from "../query/calendar";
import { MAX_NAMED_PERIODS } from "../query/namedPeriods";
import { MAX_OPTIONAL_METRICS } from "../query/optionalMetrics";
import { isParameterValueAllowed, MAX_PARAMETER_LIST_VALUES, PARAMETER_TYPES } from "../query/parameters";
import { MAX_FILTER_CONDITIONS } from "../query/savedFilters";
import { isValidUrlName } from "../query/urlNames";
import type {
  Aggregation,
  BigQueryTableRef,
  LiveTableRef,
  PostgresTableRef,
  CalendarSettings,
  ColorRef,
  ColumnHeatmap,
  ConditionalFormatRule,
  NumericFormatCondition,
  TextFormatCondition,
  DataSource,
  DimensionRef,
  DrillConfig,
  ComparisonMode,
  PieLabelPosition,
  DataWidget,
  DeltaDisplay,
  DecorationKind,
  DecorationWidget,
  Field,
  FieldRole,
  FieldSemantic,
  FieldType,
  FilterClause,
  FilterCondition,
  FilterConditionOp,
  GaugeBand,
  GaugeDisplay,
  HeatmapScale,
  HistogramDisplay,
  LegendPosition,
  MissingDataPolicy,
  TrendLine,
  TrendLineKind,
  ComboSeries,
  ReferenceLine,
  ReferenceLineKind,
  PeriodAnnotations,
  Granularity,
  HeadingLevel,
  ImageContent,
  ImageFit,
  LineContent,
  LineForm,
  MetricCalculation,
  MetricRef,
  NamedPeriod,
  NumberFormat,
  NumberFormatSettings,
  Page,
  PageNavigation,
  PageWidth,
  Parameter,
  ParameterAllowed,
  ParameterType,
  ParameterValue,
  QuerySpec,
  Report,
  DataSnapshot,
  WeekStart,
  SheetRef,
  ReportLayout,
  SavedFilter,
  ScalarValue,
  ShapeContent,
  ShapeForm,
  SortSpec,
  TableComparisonDisplay,
  TextAlign,
  TextBlock,
  TextContent,
  TextRun,
  Theme,
  Widget,
  WidgetLayout,
  WidgetDateRange,
  WidgetStyle,
  WidgetType,
} from "./types";
import { isLiveSource, isLiveTableName, LIVE_SOURCE_KINDS } from "./types";

export const CURRENT_VERSION = 3 as const;

export type ParseReportResult =
  | { ok: true; report: Report }
  | { ok: false; error: string };

type MigrationFn = (doc: Record<string, unknown>) => Record<string, unknown>;

const MIGRATIONS: Record<number, MigrationFn> = {
  // v1 -> v2: widgets became a union of data widgets and decorations; every v1 widget is a data widget.
  1: (doc) => ({ ...doc, version: 2 }),
  // v2 -> v3: the grid went from 24 columns and 36 px rows (24 px + 12 px gap) to 48 columns and 24 px rows (12 + 12).
  // Columns double exactly. Rows scale by 1.5: each top and bottom edge is mapped and rounded up on its own, so two
  // widgets that did not overlap still do not, and a widget keeps its pixel height or gains at most 12 px.
  2: (doc) => ({
    ...doc,
    version: 3,
    pages: Array.isArray(doc.pages) ? doc.pages.map((p) => (isPlainObject(p) && Array.isArray(p.widgets) ? { ...p, widgets: p.widgets.map(regridV2Widget) } : p)) : doc.pages,
  }),
};

function regridV2Widget(widget: unknown): unknown {
  if (!isPlainObject(widget) || !isPlainObject(widget.layout)) return widget;
  const { x, y, w, h } = widget.layout;
  if (typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number") return widget;
  const top = Math.ceil(y * 1.5);
  const bottom = Math.ceil((y + h) * 1.5);
  return { ...widget, layout: { ...widget.layout, x: x * 2, y: top, w: w * 2, h: bottom - top } };
}

const FIELD_TYPES: ReadonlySet<string> = new Set<FieldType>([
  "text",
  "number",
  "date",
  "boolean",
]);
const FIELD_ROLES: ReadonlySet<string> = new Set<FieldRole>(["dimension", "metric"]);
const FIELD_SEMANTIC_SET: ReadonlySet<string> = new Set<FieldSemantic>(FIELD_SEMANTICS);
const GRANULARITIES: ReadonlySet<string> = new Set<Granularity>([
  "year",
  "quarter",
  "month",
  "week",
  "day",
  "fiscalYear",
  "fiscalQuarter",
  "fiscalPeriod",
]);
const WEEK_STARTS: ReadonlySet<string> = new Set<WeekStart>(["monday", "sunday", "saturday"]);
const AGGREGATIONS: ReadonlySet<string> = new Set<Aggregation>([
  "sum",
  "avg",
  "min",
  "max",
  "count",
  "count_distinct",
]);
const WIDGET_TYPES: ReadonlySet<string> = new Set<WidgetType>([...CHART_TYPES, ...CONTROL_TYPES_LIST]);
const DECORATION_KINDS: ReadonlySet<string> = new Set<DecorationKind>([
  "text",
  "image",
  "shape",
  "line",
]);
const SHAPE_FORMS: ReadonlySet<string> = new Set<ShapeForm>(["rectangle", "ellipse"]);
const LINE_FORMS: ReadonlySet<string> = new Set<LineForm>(["line", "arrow"]);
const TEXT_ALIGNS: ReadonlySet<string> = new Set<TextAlign>(["left", "center", "right"]);
const HEADING_LEVELS: ReadonlySet<number> = new Set<HeadingLevel>([1, 2, 3]);
const IMAGE_FIT_SET: ReadonlySet<string> = new Set<ImageFit>(IMAGE_FITS);
const PAGE_WIDTHS: ReadonlySet<string> = new Set<PageWidth>(["fixed", "full"]);
const PAGE_NAVIGATIONS: ReadonlySet<string> = new Set<PageNavigation>(["tabs", "top", "left", "hidden"]);
const NUMBER_FORMATS: ReadonlySet<string> = new Set<NumberFormat>([
  "auto",
  "compact",
  "integer",
  "decimal2",
  "percent",
  "currency",
]);

class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(path: string, message: string): never {
  throw new ValidationError(path ? `${path}: ${message}` : message);
}

function expectObject(v: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(v)) {
    fail(path, "expected an object");
  }
  return v;
}

function expectArray(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) {
    fail(path, "expected an array");
  }
  return v;
}

function expectString(v: unknown, path: string, nonEmpty = false): string {
  if (typeof v !== "string") {
    fail(path, "expected a string");
  }
  if (nonEmpty && v.length === 0) {
    fail(path, "expected a non-empty string");
  }
  return v;
}

function expectBoolean(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") {
    fail(path, "expected a boolean");
  }
  return v;
}

function expectFiniteNumber(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    fail(path, "expected a finite number");
  }
  return v;
}

function expectEnum<T extends string>(v: unknown, allowed: ReadonlySet<string>, path: string): T {
  if (typeof v !== "string" || !allowed.has(v)) {
    fail(path, `expected one of ${Array.from(allowed).join(", ")}`);
  }
  return v as T;
}

function cloneDefaultTheme(): Theme {
  return {
    ...defaultTheme,
    palette: [...defaultTheme.palette],
  };
}

function validateTheme(raw: unknown, path: string): Theme {
  const obj = expectObject(raw, path);
  const paletteRaw = expectArray(obj.palette, `${path}.palette`);
  if (paletteRaw.length === 0) {
    fail(`${path}.palette`, "expected at least one colour");
  }
  const palette = paletteRaw.map((c, i) => expectString(c, `${path}.palette[${i}]`, true));
  const radius = expectFiniteNumber(obj.radius, `${path}.radius`);
  if (radius < 0) {
    fail(`${path}.radius`, "expected a non-negative number");
  }

  const id = expectString(obj.id, `${path}.id`, true);
  const surface = expectString(obj.surface, `${path}.surface`, true);
  const semanticDefaults = defaultSemanticColors({ id, surface });

  return {
    id,
    name: expectString(obj.name, `${path}.name`),
    background: expectString(obj.background, `${path}.background`, true),
    surface,
    border: expectString(obj.border, `${path}.border`, true),
    text: expectString(obj.text, `${path}.text`, true),
    mutedText: expectString(obj.mutedText, `${path}.mutedText`, true),
    accent: expectString(obj.accent, `${path}.accent`, true),
    positive:
      obj.positive === undefined
        ? semanticDefaults.positive
        : expectString(obj.positive, `${path}.positive`, true),
    negative:
      obj.negative === undefined
        ? semanticDefaults.negative
        : expectString(obj.negative, `${path}.negative`, true),
    warning:
      obj.warning === undefined
        ? semanticDefaults.warning
        : expectString(obj.warning, `${path}.warning`, true),
    palette,
    fontFamily: expectString(obj.fontFamily, `${path}.fontFamily`, true),
    radius,
  };
}

function validateReportLayout(raw: unknown, path: string): ReportLayout {
  const obj = expectObject(raw, path);
  const layout: ReportLayout = { width: expectEnum<PageWidth>(obj.width, PAGE_WIDTHS, `${path}.width`) };
  if (obj.navigation !== undefined) {
    layout.navigation = expectEnum<PageNavigation>(obj.navigation, PAGE_NAVIGATIONS, `${path}.navigation`);
  }
  return layout;
}


function validateCalendar(raw: unknown, path: string): Partial<CalendarSettings> {
  const obj = expectObject(raw, path);
  const calendar: Partial<CalendarSettings> = {};
  if (obj.fiscalYearStartMonth !== undefined) {
    const month = obj.fiscalYearStartMonth;
    if (typeof month !== "number" || !Number.isInteger(month) || month < 1 || month > 12) {
      fail(`${path}.fiscalYearStartMonth`, "expected an integer from 1 to 12");
    }
    calendar.fiscalYearStartMonth = month;
  }
  if (obj.weekStart !== undefined) {
    calendar.weekStart = expectEnum<WeekStart>(obj.weekStart, WEEK_STARTS, `${path}.weekStart`);
  }
  if (obj.timeZone !== undefined) {
    // Not checked against this runtime's Intl: a zone another browser knows must still open here (todayIso falls back to UTC).
    calendar.timeZone = expectString(obj.timeZone, `${path}.timeZone`, true);
  }
  return calendar;
}

function readNumberFormat(obj: Record<string, unknown>, path: string): NumberFormatSettings {
  const format: NumberFormatSettings = {};
  if (obj.numberFormat !== undefined) {
    format.numberFormat = expectEnum<NumberFormat>(obj.numberFormat, NUMBER_FORMATS, `${path}.numberFormat`);
  }
  if (obj.currency !== undefined) format.currency = expectString(obj.currency, `${path}.currency`);
  return format;
}

function validateField(raw: unknown, path: string): Field {
  const obj = expectObject(raw, path);
  const field: Field = {
    id: expectString(obj.id, `${path}.id`, true),
    sourceName: expectString(obj.sourceName, `${path}.sourceName`),
    name: expectString(obj.name, `${path}.name`),
    type: expectEnum<FieldType>(obj.type, FIELD_TYPES, `${path}.type`),
    role: expectEnum<FieldRole>(obj.role, FIELD_ROLES, `${path}.role`),
    ...readNumberFormat(obj, path),
  };

  if (obj.semantic !== undefined) {
    const semantic = expectEnum<FieldSemantic>(obj.semantic, FIELD_SEMANTIC_SET, `${path}.semantic`);
    if (SEMANTIC_TYPE[semantic] !== field.type) fail(`${path}.semantic`, `"${semantic}" needs a ${SEMANTIC_TYPE[semantic]} field`);
    field.semantic = semantic;
  }
  if (obj.description !== undefined) {
    const description = expectString(obj.description, `${path}.description`);
    if (description.length > MAX_DESCRIPTION_LENGTH) fail(`${path}.description`, `expected at most ${MAX_DESCRIPTION_LENGTH} characters`);
    field.description = description;
  }
  if (obj.formula !== undefined) field.formula = expectString(obj.formula, `${path}.formula`);
  if (obj.typeOverridden !== undefined) {
    field.typeOverridden = expectBoolean(obj.typeOverridden, `${path}.typeOverridden`);
  }
  if (obj.dateFormat !== undefined) {
    field.dateFormat = expectString(obj.dateFormat, `${path}.dateFormat`);
  }
  if (obj.dateFormatAmbiguous !== undefined) {
    field.dateFormatAmbiguous = expectBoolean(
      obj.dateFormatAmbiguous,
      `${path}.dateFormatAmbiguous`,
    );
  }
  if (obj.decimalSeparator !== undefined) {
    if (obj.decimalSeparator !== "." && obj.decimalSeparator !== ",") {
      fail(`${path}.decimalSeparator`, 'expected "." or ","');
    }
    field.decimalSeparator = obj.decimalSeparator;
  }
  if (obj.nativeType !== undefined) field.nativeType = expectString(obj.nativeType, `${path}.nativeType`, true);
  if (obj.defaultAgg !== undefined) {
    field.defaultAgg = expectEnum<Aggregation>(
      obj.defaultAgg,
      AGGREGATIONS,
      `${path}.defaultAgg`,
    );
  }

  return field;
}

const DATA_SOURCE_KINDS: ReadonlySet<string> = new Set(["csv", "sheets", ...LIVE_SOURCE_KINDS]);

const SHEET_ID = /^[\w-]+$/;
const BIGQUERY_PROJECT_ID = /^[\w.:-]+$/;
const BIGQUERY_DATASET_ID = /^\w+$/;
const BIGQUERY_TABLE_ID = /^[\w-]+$/;
const BIGQUERY_LOCATION = /^[A-Za-z0-9-]+$/;

/** Postgres truncates identifiers at 63 bytes. Any other text is a valid quoted name. */
function validatePostgresRef(raw: unknown, path: string): PostgresTableRef {
  const obj = expectObject(raw, path);
  const name = (key: "schema" | "table") => {
    const value = expectString(obj[key], `${path}.${key}`, true);
    if (new TextEncoder().encode(value).length > 63 || value.includes("\0")) fail(`${path}.${key}`, "expected a PostgreSQL name of at most 63 bytes");
    return value;
  };
  return { schema: name("schema"), table: name("table") };
}

function validateLiveTableRef(raw: unknown, path: string): LiveTableRef {
  const obj = expectObject(raw, path);
  const name = (key: "catalog" | "schema" | "table") => {
    const value = expectString(obj[key], `${path}.${key}`, true);
    if (!isLiveTableName(value)) fail(`${path}.${key}`, "expected a table, schema or catalog name of at most 255 characters");
    return value;
  };
  return { ...(obj.catalog !== undefined && { catalog: name("catalog") }), schema: name("schema"), table: name("table") };
}

function validateBigQueryRef(raw: unknown, path: string): BigQueryTableRef {
  const obj = expectObject(raw, path);
  const part = (
    key: "projectId" | "datasetId" | "tableId" | "billingProjectId" | "location",
    pattern: RegExp,
    expected: string,
  ) => {
    const value = expectString(obj[key], `${path}.${key}`, true);
    if (!pattern.test(value)) fail(`${path}.${key}`, expected);
    return value;
  };
  const ref: BigQueryTableRef = {
    projectId: part("projectId", BIGQUERY_PROJECT_ID, "expected a BigQuery project id (letters, digits, _ - . and :)"),
    datasetId: part("datasetId", BIGQUERY_DATASET_ID, "expected a BigQuery dataset id (letters, digits, and _)"),
    tableId: part("tableId", BIGQUERY_TABLE_ID, "expected a BigQuery table id (letters, digits, _ and -)"),
  };
  if (obj.billingProjectId !== undefined) {
    const billingProjectId = part(
      "billingProjectId",
      BIGQUERY_PROJECT_ID,
      "expected a BigQuery billing project id (letters, digits, _ - . and :)",
    );
    // Absent: queries are billed to the table's own project. Only a distinct override is kept.
    if (billingProjectId !== ref.projectId) ref.billingProjectId = billingProjectId;
  }
  if (obj.location !== undefined) {
    ref.location = part("location", BIGQUERY_LOCATION, "expected a BigQuery location (letters, digits, and -)");
  }
  return ref;
}

function validateSheetRef(raw: unknown, path: string): SheetRef {
  const obj = expectObject(raw, path);
  if (typeof obj.published !== "boolean") fail(`${path}.published`, "expected a boolean");
  const id = expectString(obj.id, `${path}.id`, true);
  // Google sheet and file ids (including "2PACX-" published ids) are word characters and hyphens; the id ends up in URLs.
  if (!SHEET_ID.test(id)) fail(`${path}.id`, "expected a Google Sheets id (letters, digits, _ and -)");
  const ref: SheetRef = { id, published: obj.published };
  if (obj.private !== undefined) ref.private = expectBoolean(obj.private, `${path}.private`);
  if (ref.private && ref.published) fail(path, "a sheet cannot be both published and private");
  if (obj.gid !== undefined) ref.gid = expectString(obj.gid, `${path}.gid`, true);
  if (obj.range !== undefined) ref.range = expectString(obj.range, `${path}.range`, true);
  if (obj.tabName !== undefined) ref.tabName = expectString(obj.tabName, `${path}.tabName`, true);
  return ref;
}

const SNAPSHOT_HASH = /^[0-9a-f]{64}$/;

function validateSnapshot(raw: unknown, path: string): DataSnapshot {
  const obj = expectObject(raw, path);
  const hash = expectString(obj.hash, `${path}.hash`, true);
  if (!SNAPSHOT_HASH.test(hash)) fail(`${path}.hash`, "expected a lowercase hex sha256");
  const rowCount = expectFiniteNumber(obj.rowCount, `${path}.rowCount`);
  if (!Number.isInteger(rowCount) || rowCount < 0) fail(`${path}.rowCount`, "expected a non-negative integer");
  const createdAt = expectString(obj.createdAt, `${path}.createdAt`, true);
  if (Number.isNaN(Date.parse(createdAt))) fail(`${path}.createdAt`, "expected an ISO timestamp");
  return { hash, rowCount, createdAt };
}

const PARAMETER_TYPE_SET: ReadonlySet<string> = new Set<ParameterType>(PARAMETER_TYPES);

function expectParameterValue(v: unknown, type: ParameterType, path: string): ParameterValue {
  switch (type) {
    case "number":
      return expectFiniteNumber(v, path);
    case "text":
      return expectString(v, path);
    case "boolean":
      return expectBoolean(v, path);
  }
}

function validateParameterAllowed(raw: unknown, type: ParameterType, path: string): ParameterAllowed {
  const obj = expectObject(raw, path);
  if (obj.kind === "list") {
    const valuesRaw = expectArray(obj.values, `${path}.values`);
    if (valuesRaw.length === 0) fail(`${path}.values`, "expected a non-empty array");
    if (valuesRaw.length > MAX_PARAMETER_LIST_VALUES) {
      fail(`${path}.values`, `expected at most ${MAX_PARAMETER_LIST_VALUES} values`);
    }
    const values = valuesRaw.map((v, i) => expectParameterValue(v, type, `${path}.values[${i}]`));
    return { kind: "list", values };
  }
  if (obj.kind === "range") {
    if (type !== "number") fail(path, 'range is only allowed for "number" parameters');
    const min = expectFiniteNumber(obj.min, `${path}.min`);
    const max = expectFiniteNumber(obj.max, `${path}.max`);
    if (min >= max) fail(`${path}.max`, "expected a maximum above the minimum");
    const allowed: Extract<ParameterAllowed, { kind: "range" }> = { kind: "range", min, max };
    if (obj.step !== undefined) {
      const step = expectFiniteNumber(obj.step, `${path}.step`);
      if (step <= 0) fail(`${path}.step`, "expected a positive number");
      allowed.step = step;
    }
    return allowed;
  }
  fail(`${path}.kind`, 'expected "list" or "range"');
}

function validateParameter(raw: unknown, path: string): Parameter {
  const obj = expectObject(raw, path);
  const id = expectString(obj.id, `${path}.id`, true);
  const name = expectString(obj.name, `${path}.name`);
  if (name.trim().length === 0) fail(`${path}.name`, "expected a non-empty string");
  const type = expectEnum<ParameterType>(obj.type, PARAMETER_TYPE_SET, `${path}.type`);
  const defaultValue = expectParameterValue(obj.defaultValue, type, `${path}.defaultValue`);
  const param: Parameter = { id, name, type, defaultValue };
  if (obj.allowed !== undefined) {
    param.allowed = validateParameterAllowed(obj.allowed, type, `${path}.allowed`);
    if (!isParameterValueAllowed(param, defaultValue)) {
      fail(`${path}.defaultValue`, "default value must be allowed");
    }
  }
  return param;
}

function validateParameters(raw: unknown, path: string, seenIds: Set<string>): Parameter[] {
  const arr = expectArray(raw, path);
  const seenNames = new Set<string>();
  return arr.map((item, i) => {
    const itemPath = `${path}[${i}]`;
    const param = validateParameter(item, itemPath);
    if (seenIds.has(param.id)) fail(`${itemPath}.id`, `duplicate parameter id "${param.id}"`);
    seenIds.add(param.id);
    const nameKey = param.name.trim().toLowerCase();
    if (seenNames.has(nameKey)) fail(`${itemPath}.name`, `duplicate parameter name "${param.name}"`);
    seenNames.add(nameKey);
    return param;
  });
}

function validateDataSource(raw: unknown, path: string, seenParameterIds: Set<string>): DataSource {
  const obj = expectObject(raw, path);
  const kind = expectEnum<DataSource["kind"]>(obj.kind, DATA_SOURCE_KINDS, `${path}.kind`);

  const fieldsRaw = expectArray(obj.fields, `${path}.fields`);
  const ds: DataSource = {
    id: expectString(obj.id, `${path}.id`, true),
    name: expectString(obj.name, `${path}.name`),
    kind,
    fileName: expectString(obj.fileName, `${path}.fileName`),
    fields: fieldsRaw.map((f, i) => validateField(f, `${path}.fields[${i}]`)),
  };
  if (obj.description !== undefined) ds.description = expectString(obj.description, `${path}.description`);
  // The server leaves it out for someone who can't edit.
  if (kind === "sheets" && obj.sheet !== undefined) ds.sheet = validateSheetRef(obj.sheet, `${path}.sheet`);
  if (kind === "bigquery") ds.bigquery = validateBigQueryRef(obj.bigquery, `${path}.bigquery`);
  if (kind === "postgres") ds.postgres = validatePostgresRef(obj.postgres, `${path}.postgres`);
  if (isLiveSource({ kind }) && !ds.bigquery && !ds.postgres) ds.liveTable = validateLiveTableRef(obj.liveTable, `${path}.liveTable`);
  if (kind === "csv" && obj.workbookSheet !== undefined) ds.workbookSheet = expectString(obj.workbookSheet, `${path}.workbookSheet`, true);

  if (obj.rowCount !== undefined) {
    const rowCount = expectFiniteNumber(obj.rowCount, `${path}.rowCount`);
    if (!Number.isInteger(rowCount) || rowCount < 0) {
      fail(`${path}.rowCount`, "expected a non-negative integer");
    }
    ds.rowCount = rowCount;
  }
  if (obj.snapshot !== undefined) ds.snapshot = validateSnapshot(obj.snapshot, `${path}.snapshot`);
  if (obj.parameters !== undefined) {
    ds.parameters = validateParameters(obj.parameters, `${path}.parameters`, seenParameterIds);
  }

  return ds;
}

function validateDimensionRef(raw: unknown, path: string): DimensionRef {
  const obj = expectObject(raw, path);
  const dim: DimensionRef = {
    fieldId: expectString(obj.fieldId, `${path}.fieldId`, true),
  };
  if (obj.granularity !== undefined) {
    dim.granularity = expectEnum<Granularity>(
      obj.granularity,
      GRANULARITIES,
      `${path}.granularity`,
    );
  }
  return { ...dim, ...readLabel(obj, path) };
}

function readLabel(obj: Record<string, unknown>, path: string): { label?: string } {
  if (obj.label === undefined) return {};
  const label = expectString(obj.label, `${path}.label`);
  return label.trim() ? { label } : {};
}

const METRIC_CALCULATIONS = new Set<MetricCalculation>(["runningTotal", "percentOfTotal", "difference", "percentChange"]);

function validateMetricRef(raw: unknown, path: string): MetricRef {
  const obj = expectObject(raw, path);
  const fieldId = expectString(obj.fieldId, `${path}.fieldId`, true);
  const metric: MetricRef = { fieldId };
  // Aggregated calculated fields carry their own aggregation.
  if (obj.agg !== undefined) metric.agg = expectEnum<Aggregation>(obj.agg, AGGREGATIONS, `${path}.agg`);
  if (fieldId === "*" && metric.agg !== "count") {
    fail(`${path}.agg`, 'wildcard fieldId "*" is only valid with agg "count"');
  }
  if (obj.showAs !== undefined) metric.showAs = expectEnum<MetricCalculation>(obj.showAs, METRIC_CALCULATIONS, `${path}.showAs`);
  return { ...metric, ...readNumberFormat(obj, path), ...readLabel(obj, path) };
}

function validateScalarValue(v: unknown, path: string): ScalarValue {
  if (v === null || typeof v === "string" || typeof v === "boolean") {
    return v;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) {
      fail(path, "expected a finite number");
    }
    return v;
  }
  fail(path, "expected string, number, boolean, or null");
}

function validateFilterClause(raw: unknown, path: string): FilterClause {
  const obj = expectObject(raw, path);
  const dimension = validateDimensionRef(obj.dimension, `${path}.dimension`);

  if (obj.kind === "in") {
    const valuesRaw = expectArray(obj.values, `${path}.values`);
    const values = valuesRaw.map((v, i) => validateScalarValue(v, `${path}.values[${i}]`));
    return { kind: "in", dimension, values };
  }

  if (obj.kind === "contains") {
    return { kind: "contains", dimension, text: expectString(obj.text, `${path}.text`) };
  }

  if (obj.kind === "range") {
    const clause: Extract<FilterClause, { kind: "range" }> = {
      kind: "range",
      dimension,
    };
    if (obj.from !== undefined) {
      if (typeof obj.from !== "string" && (typeof obj.from !== "number" || !Number.isFinite(obj.from))) {
        fail(`${path}.from`, "expected a string or finite number");
      }
      clause.from = obj.from;
    }
    if (obj.to !== undefined) {
      if (typeof obj.to !== "string" && (typeof obj.to !== "number" || !Number.isFinite(obj.to))) {
        fail(`${path}.to`, "expected a string or finite number");
      }
      clause.to = obj.to;
    }
    if (obj.toExclusive !== undefined) {
      if (expectBoolean(obj.toExclusive, `${path}.toExclusive`)) clause.toExclusive = true;
    }
    return clause;
  }

  fail(`${path}.kind`, 'expected "in", "range" or "contains"');
}

function validateSortSpec(raw: unknown, path: string): SortSpec {
  const obj = expectObject(raw, path);
  const column = expectString(obj.column, `${path}.column`, true);
  if (obj.dir !== "asc" && obj.dir !== "desc") {
    fail(`${path}.dir`, 'expected "asc" or "desc"');
  }
  return { column, dir: obj.dir };
}

function validateQuerySpec(raw: unknown, path: string): QuerySpec {
  const obj = expectObject(raw, path);
  const dimsRaw = obj.dimensions === undefined ? [] : expectArray(obj.dimensions, `${path}.dimensions`);
  const metricsRaw = obj.metrics === undefined ? [] : expectArray(obj.metrics, `${path}.metrics`);
  const filtersRaw = obj.filters === undefined ? [] : expectArray(obj.filters, `${path}.filters`);
  const sortRaw = obj.sort === undefined ? [] : expectArray(obj.sort, `${path}.sort`);

  const query: QuerySpec = {
    dimensions: dimsRaw.map((d, i) => validateDimensionRef(d, `${path}.dimensions[${i}]`)),
    metrics: metricsRaw.map((m, i) => validateMetricRef(m, `${path}.metrics[${i}]`)),
    filters: filtersRaw.map((f, i) => validateFilterClause(f, `${path}.filters[${i}]`)),
    sort: sortRaw.map((s, i) => validateSortSpec(s, `${path}.sort[${i}]`)),
  };

  if (obj.limit !== undefined) {
    const limit = expectFiniteNumber(obj.limit, `${path}.limit`);
    if (!Number.isInteger(limit) || limit < 0) {
      fail(`${path}.limit`, "expected a non-negative integer");
    }
    query.limit = limit;
  }

  if (obj.breakdownLimit !== undefined) {
    const n = expectFiniteNumber(obj.breakdownLimit, `${path}.breakdownLimit`);
    if (!Number.isInteger(n) || n < 0) fail(`${path}.breakdownLimit`, "expected a non-negative integer");
    query.breakdownLimit = n;
  }
  if (obj.breakdownOthers !== undefined) {
    query.breakdownOthers = expectBoolean(obj.breakdownOthers, `${path}.breakdownOthers`);
  }
  if (obj.pivotColumns !== undefined) {
    const n = expectFiniteNumber(obj.pivotColumns, `${path}.pivotColumns`);
    if (!Number.isInteger(n) || n < 0 || n > query.dimensions.length) {
      fail(`${path}.pivotColumns`, "expected a whole number no larger than the number of dimensions");
    }
    query.pivotColumns = n;
  }
  if (obj.columnLimit !== undefined) {
    const n = expectFiniteNumber(obj.columnLimit, `${path}.columnLimit`);
    if (!Number.isInteger(n) || n < 1) fail(`${path}.columnLimit`, "expected a positive integer");
    query.columnLimit = n;
  }

  return query;
}

function validateGaugeBand(raw: unknown, path: string): GaugeBand {
  const obj = expectObject(raw, path);
  return { to: expectFiniteNumber(obj.to, `${path}.to`), color: expectColor(obj.color, `${path}.color`) };
}

function validateWidgetLayout(raw: unknown, path: string): WidgetLayout {
  const obj = expectObject(raw, path);
  const x = expectFiniteNumber(obj.x, `${path}.x`);
  const y = expectFiniteNumber(obj.y, `${path}.y`);
  const w = expectFiniteNumber(obj.w, `${path}.w`);
  const h = expectFiniteNumber(obj.h, `${path}.h`);

  if (x < 0) fail(`${path}.x`, "expected a non-negative number");
  if (y < 0) fail(`${path}.y`, "expected a non-negative number");
  if (w <= 0) fail(`${path}.w`, "expected a positive number");
  if (h <= 0) fail(`${path}.h`, "expected a positive number");

  return { x, y, w, h };
}

const NUMERIC_FORMAT_OPS = new Set(["empty", "gt", "gte", "lt", "lte", "eq", "between"]);
const TEXT_FORMAT_OPS = new Set(["empty", "equals", "contains", "startsWith"]);
const FORMAT_TARGETS = new Set(["cell", "row"]);
const FORMAT_KINDS = new Set(["metric", "dimension"]);

function validateColumnHeatmap(raw: unknown, path: string): ColumnHeatmap {
  const obj = expectObject(raw, path);
  const { fieldId, agg } = validateMetricRef(obj.field, `${path}.field`);
  const occurrence = obj.occurrence === undefined ? undefined : expectNonNegative(obj.occurrence, `${path}.occurrence`);
  if (occurrence !== undefined && !Number.isSafeInteger(occurrence)) {
    fail(`${path}.occurrence`, "expected a non-negative integer");
  }
  return {
    field: { fieldId, agg },
    ...(occurrence !== undefined && { occurrence }),
    low: expectColor(obj.low, `${path}.low`),
    ...(obj.mid !== undefined && { mid: expectColor(obj.mid, `${path}.mid`) }),
    high: expectColor(obj.high, `${path}.high`),
    ...(obj.midValue !== undefined && { midValue: expectFiniteNumber(obj.midValue, `${path}.midValue`) }),
  };
}

function validateConditionalFormatRule(raw: unknown, path: string): ConditionalFormatRule {
  const obj = expectObject(raw, path);
  const kind = expectEnum<ConditionalFormatRule["kind"]>(obj.kind, FORMAT_KINDS, `${path}.kind`);
  const target = expectEnum<ConditionalFormatRule["target"]>(obj.target, FORMAT_TARGETS, `${path}.target`);
  const occurrence = obj.occurrence === undefined ? undefined : expectNonNegative(obj.occurrence, `${path}.occurrence`);
  if (occurrence !== undefined && !Number.isSafeInteger(occurrence)) {
    fail(`${path}.occurrence`, "expected a non-negative integer");
  }
  const paint = {
    target,
    ...(occurrence !== undefined && { occurrence }),
    ...(obj.background !== undefined && { background: expectColor(obj.background, `${path}.background`) }),
    ...(obj.text !== undefined && { text: expectColor(obj.text, `${path}.text`) }),
  };
  const conditionPath = `${path}.condition`;
  const condition = expectObject(obj.condition, conditionPath);
  if (kind === "metric") {
    const { fieldId, agg } = validateMetricRef(obj.field, `${path}.field`);
    const op = expectEnum<NumericFormatCondition["op"]>(condition.op, NUMERIC_FORMAT_OPS, `${conditionPath}.op`);
    const bound = (key: "value" | "end") =>
      condition[key] === null ? null : expectFiniteNumber(condition[key], `${conditionPath}.${key}`);
    const numeric = op === "empty" ? { op } : op === "between"
      ? { op, value: bound("value"), end: bound("end") }
      : { op, value: bound("value") };
    return { ...paint, kind, field: { fieldId, agg }, condition: numeric };
  }
  const field = validateDimensionRef(obj.field, `${path}.field`);
  const op = expectEnum<TextFormatCondition["op"]>(condition.op, TEXT_FORMAT_OPS, `${conditionPath}.op`);
  return {
    ...paint,
    kind,
    field,
    condition: op === "empty" ? { op } : { op, value: expectString(condition.value, `${conditionPath}.value`) },
  };
}

function validateWidgetStyle(raw: unknown, path: string, knownPeriodIds: ReadonlySet<string>): WidgetStyle {
  const obj = expectObject(raw, path);
  const style: WidgetStyle = {};

  if (obj.title !== undefined) style.title = expectString(obj.title, `${path}.title`);
  if (obj.showTitle !== undefined) style.showTitle = expectBoolean(obj.showTitle, `${path}.showTitle`);
  if (obj.showLegend !== undefined) style.showLegend = expectBoolean(obj.showLegend, `${path}.showLegend`);
  if (obj.showLabels !== undefined) style.showLabels = expectBoolean(obj.showLabels, `${path}.showLabels`);
  if (obj.horizontal !== undefined) style.horizontal = expectBoolean(obj.horizontal, `${path}.horizontal`);
  if (obj.stacked !== undefined) style.stacked = expectBoolean(obj.stacked, `${path}.stacked`);
  if (obj.smooth !== undefined) style.smooth = expectBoolean(obj.smooth, `${path}.smooth`);
  if (obj.area !== undefined) style.area = expectBoolean(obj.area, `${path}.area`);
  if (obj.donut !== undefined) style.donut = expectBoolean(obj.donut, `${path}.donut`);
  if (obj.pieLabelPosition !== undefined) {
    style.pieLabelPosition = expectEnum<PieLabelPosition>(obj.pieLabelPosition, PIE_LABEL_POSITIONS, `${path}.pieLabelPosition`);
  }
  if (obj.pieLegendTable !== undefined) style.pieLegendTable = expectBoolean(obj.pieLegendTable, `${path}.pieLegendTable`);
  if (obj.showTotals !== undefined) style.showTotals = expectBoolean(obj.showTotals, `${path}.showTotals`);
  if (obj.conditionalFormatting !== undefined) {
    const rulesPath = `${path}.conditionalFormatting`;
    style.conditionalFormatting = expectArray(obj.conditionalFormatting, rulesPath)
      .map((rule, index) => validateConditionalFormatRule(rule, `${rulesPath}[${index}]`));
  }
  if (obj.heatmaps !== undefined) {
    const heatmapsPath = `${path}.heatmaps`;
    style.heatmaps = expectArray(obj.heatmaps, heatmapsPath)
      .map((heatmap, index) => validateColumnHeatmap(heatmap, `${heatmapsPath}[${index}]`));
  }
  if (obj.pageSize !== undefined) {
    if (!isTablePageSize(obj.pageSize)) fail(`${path}.pageSize`, `expected one of ${TABLE_PAGE_SIZES.join(", ")}`);
    style.pageSize = obj.pageSize;
  }
  if (obj.color !== undefined) style.color = expectString(obj.color, `${path}.color`);
  if (obj.deltaDisplay !== undefined) {
    style.deltaDisplay = expectEnum<DeltaDisplay>(obj.deltaDisplay, DELTA_DISPLAYS, `${path}.deltaDisplay`);
  }
  if (obj.lowerIsBetter !== undefined) style.lowerIsBetter = expectBoolean(obj.lowerIsBetter, `${path}.lowerIsBetter`);
  if (obj.showSparkline !== undefined) style.showSparkline = expectBoolean(obj.showSparkline, `${path}.showSparkline`);
  if (obj.comparisonDisplay !== undefined) {
    style.comparisonDisplay = expectEnum<TableComparisonDisplay>(
      obj.comparisonDisplay,
      TABLE_COMPARISON_DISPLAYS,
      `${path}.comparisonDisplay`,
    );
  }

  if (obj.waterfallTotal !== undefined) style.waterfallTotal = expectBoolean(obj.waterfallTotal, `${path}.waterfallTotal`);
  if (obj.gaugeDisplay !== undefined) style.gaugeDisplay = expectEnum<GaugeDisplay>(obj.gaugeDisplay, GAUGE_DISPLAYS, `${path}.gaugeDisplay`);
  if (obj.gaugeMin !== undefined) style.gaugeMin = expectFiniteNumber(obj.gaugeMin, `${path}.gaugeMin`);
  if (obj.gaugeMax !== undefined) style.gaugeMax = expectFiniteNumber(obj.gaugeMax, `${path}.gaugeMax`);
  if (obj.gaugeTarget !== undefined) style.gaugeTarget = expectFiniteNumber(obj.gaugeTarget, `${path}.gaugeTarget`);
  if (style.gaugeMin !== undefined && style.gaugeMax !== undefined && style.gaugeMin >= style.gaugeMax) {
    fail(`${path}.gaugeMax`, "expected a maximum above the minimum");
  }
  if (obj.gaugeBands !== undefined) {
    const bands = expectArray(obj.gaugeBands, `${path}.gaugeBands`).map((b, i) => validateGaugeBand(b, `${path}.gaugeBands[${i}]`));
    if (bands.length > 2) fail(`${path}.gaugeBands`, "expected at most two bands");
    if (bands.some((b, i) => i > 0 && b.to <= bands[i - 1]!.to)) fail(`${path}.gaugeBands`, "expected bands in increasing order");
    style.gaugeBands = bands;
  }
  if (obj.heatmapScale !== undefined) style.heatmapScale = expectEnum<HeatmapScale>(obj.heatmapScale, HEATMAP_SCALES, `${path}.heatmapScale`);
  if (obj.mapScope !== undefined) {
    const scope = expectString(obj.mapScope, `${path}.mapScope`);
    if (scope !== "world" && !/^[A-Z]{2}$/.test(scope)) fail(`${path}.mapScope`, 'expected "world" or an ISO alpha-2 country code');
    style.mapScope = scope;
  }
  if (obj.pivotRowTotals !== undefined) style.pivotRowTotals = expectBoolean(obj.pivotRowTotals, `${path}.pivotRowTotals`);
  if (obj.pivotColumnTotals !== undefined) style.pivotColumnTotals = expectBoolean(obj.pivotColumnTotals, `${path}.pivotColumnTotals`);
  if (obj.pivotSubtotals !== undefined) style.pivotSubtotals = expectBoolean(obj.pivotSubtotals, `${path}.pivotSubtotals`);
  if (obj.pivotExpandLevels !== undefined) {
    const n = expectFiniteNumber(obj.pivotExpandLevels, `${path}.pivotExpandLevels`);
    if (!Number.isInteger(n) || n < 1) fail(`${path}.pivotExpandLevels`, "expected a whole number of at least 1");
    style.pivotExpandLevels = n;
  }
  if (obj.legendPosition !== undefined) {
    style.legendPosition = expectEnum<LegendPosition>(obj.legendPosition, LEGEND_POSITIONS, `${path}.legendPosition`);
  }
  if (obj.logScale !== undefined) style.logScale = expectBoolean(obj.logScale, `${path}.logScale`);
  if (obj.missingData !== undefined) {
    // Any policy on any type, as style is kept across a type change: a bar draws and shows "connect" as "gap"
    // (`missingDataPolicy`), so a line switched to bars and back keeps its choice.
    style.missingData = expectEnum<MissingDataPolicy>(obj.missingData, MISSING_DATA_POLICIES, `${path}.missingData`);
  }
  if (obj.trendLine !== undefined) {
    const trend = expectObject(obj.trendLine, `${path}.trendLine`);
    const trendLine: TrendLine = { kind: expectEnum<TrendLineKind>(trend.kind, TREND_LINE_KINDS, `${path}.trendLine.kind`) };
    if (trend.period !== undefined) {
      const period = expectFiniteNumber(trend.period, `${path}.trendLine.period`);
      if (!isMovingAveragePeriod(period)) fail(`${path}.trendLine.period`, `expected ${MOVING_AVERAGE_PERIOD_RULE}`);
      trendLine.period = period;
    }
    style.trendLine = trendLine;
  }
  if (obj.percentStacked !== undefined) style.percentStacked = expectBoolean(obj.percentStacked, `${path}.percentStacked`);
  if (obj.comboSeries !== undefined) {
    const entries = expectArray(obj.comboSeries, `${path}.comboSeries`);
    if (entries.length > MAX_COMBO_SERIES) fail(`${path}.comboSeries`, `expected at most ${MAX_COMBO_SERIES} entries`);
    style.comboSeries = entries.map((raw, i) => validateComboSeries(raw, `${path}.comboSeries[${i}]`));
  }
  if (obj.referenceLines !== undefined) {
    const lines = expectArray(obj.referenceLines, `${path}.referenceLines`);
    if (lines.length > MAX_REFERENCE_LINES) fail(`${path}.referenceLines`, `expected at most ${MAX_REFERENCE_LINES} lines`);
    style.referenceLines = lines.map((raw, i) => validateReferenceLine(raw, `${path}.referenceLines[${i}]`));
  }
  if (obj.periodAnnotations !== undefined) {
    style.periodAnnotations = validatePeriodAnnotations(obj.periodAnnotations, `${path}.periodAnnotations`, knownPeriodIds);
  }
  for (const [minKey, maxKey] of [["axisMin", "axisMax"], ["axisMin2", "axisMax2"]] as const) {
    if (obj[minKey] !== undefined) style[minKey] = expectFiniteNumber(obj[minKey], `${path}.${minKey}`);
    if (obj[maxKey] !== undefined) style[maxKey] = expectFiniteNumber(obj[maxKey], `${path}.${maxKey}`);
    // The editor's rule (`axisRangeIssue`); the log rule is not checked here, as a log scale may be turned on later.
    if (axisRangeIssue(style[minKey], style[maxKey]) !== null) fail(`${path}.${maxKey}`, "expected a maximum above the minimum");
  }
  if (obj.histogramBinCount !== undefined) {
    const count = expectFiniteNumber(obj.histogramBinCount, `${path}.histogramBinCount`);
    if (!Number.isInteger(count) || count < 2 || count > 100) {
      fail(`${path}.histogramBinCount`, "expected a whole number from 2 to 100");
    }
    style.histogramBinCount = count;
  }
  if (obj.histogramBinWidth !== undefined) {
    const width = expectFiniteNumber(obj.histogramBinWidth, `${path}.histogramBinWidth`);
    if (width <= 0) fail(`${path}.histogramBinWidth`, "expected a positive number");
    style.histogramBinWidth = width;
  }
  if (obj.histogramDisplay !== undefined) {
    style.histogramDisplay = expectEnum<HistogramDisplay>(obj.histogramDisplay, HISTOGRAM_DISPLAYS, `${path}.histogramDisplay`);
  }
  if (obj.boxplotOutliers !== undefined) {
    style.boxplotOutliers = expectBoolean(obj.boxplotOutliers, `${path}.boxplotOutliers`);
  }

  return { ...style, ...readNumberFormat(obj, path) };
}

const COMBO_TYPES: ReadonlySet<string> = new Set(["bar", "line"]);
const COMBO_AXES: ReadonlySet<string> = new Set(["left", "right"]);
const REFERENCE_LINE_KINDS: ReadonlySet<string> = new Set<ReferenceLineKind>(["constant", "average", "median", "min", "max", "percentile"]);

function validateComboSeries(raw: unknown, path: string): ComboSeries {
  const obj = expectObject(raw, path);
  const entry: ComboSeries = {};
  if (obj.type !== undefined) entry.type = expectEnum<"bar" | "line">(obj.type, COMBO_TYPES, `${path}.type`);
  if (obj.axis !== undefined) entry.axis = expectEnum<"left" | "right">(obj.axis, COMBO_AXES, `${path}.axis`);
  return entry;
}

function validateReferenceLine(raw: unknown, path: string): ReferenceLine {
  const obj = expectObject(raw, path);
  const line: ReferenceLine = { kind: expectEnum<ReferenceLineKind>(obj.kind, REFERENCE_LINE_KINDS, `${path}.kind`) };
  if (obj.value !== undefined) {
    const value = expectFiniteNumber(obj.value, `${path}.value`);
    if (line.kind === "percentile" && (value < 0 || value > 100)) fail(`${path}.value`, "expected a percentile from 0 to 100");
    line.value = value;
  }
  if (obj.metric !== undefined) {
    const metric = expectFiniteNumber(obj.metric, `${path}.metric`);
    if (!Number.isInteger(metric) || metric < 0 || metric >= MAX_CHART_METRICS) fail(`${path}.metric`, `expected a metric index from 0 to ${MAX_CHART_METRICS - 1}`);
    line.metric = metric;
  }
  if (obj.label !== undefined) {
    const label = expectString(obj.label, `${path}.label`);
    if (label.length > MAX_REFERENCE_LABEL) fail(`${path}.label`, `expected at most ${MAX_REFERENCE_LABEL} characters`);
    line.label = label;
  }
  if (obj.color !== undefined) line.color = expectColor(obj.color, `${path}.color`);
  if (obj.dashed !== undefined) line.dashed = expectBoolean(obj.dashed, `${path}.dashed`);
  return line;
}

function validatePeriodAnnotations(raw: unknown, path: string, knownPeriodIds: ReadonlySet<string>): PeriodAnnotations {
  if (raw === "all") return "all";
  if (!Array.isArray(raw)) fail(path, 'expected "all" or an array of named period ids');
  if (raw.length > MAX_NAMED_PERIODS) fail(path, `expected at most ${MAX_NAMED_PERIODS} named periods`);
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const id = expectString(item, `${path}[${i}]`, true);
    if (!knownPeriodIds.has(id)) fail(`${path}[${i}]`, `unknown named period "${id}"`);
    if (seen.has(id)) fail(`${path}[${i}]`, `duplicate named period "${id}"`);
    seen.add(id);
    return id;
  });
}

const GAUGE_DISPLAYS: ReadonlySet<string> = new Set<GaugeDisplay>(["gauge", "bullet"]);
const HEATMAP_SCALES: ReadonlySet<string> = new Set<HeatmapScale>(["sequential", "diverging"]);
const HISTOGRAM_DISPLAYS: ReadonlySet<string> = new Set<HistogramDisplay>(["stacked", "overlaid"]);
const LEGEND_POSITIONS: ReadonlySet<string> = new Set<LegendPosition>(["top", "bottom", "left", "right"]);
const MISSING_DATA_POLICIES: ReadonlySet<string> = new Set<MissingDataPolicy>(["gap", "zero", "connect"]);
const TREND_LINE_KINDS: ReadonlySet<string> = new Set<TrendLineKind>(["linear", "exponential", "polynomial", "movingAverage"]);

function validateDrillConfig(raw: unknown, path: string): DrillConfig {
  const obj = expectObject(raw, path);
  const hierarchyRaw = expectArray(obj.hierarchy, `${path}.hierarchy`);
  return {
    hierarchy: hierarchyRaw.map((d, i) => validateDimensionRef(d, `${path}.hierarchy[${i}]`)),
  };
}

function expectColor(v: unknown, path: string): ColorRef {
  if (!isColorRef(v)) {
    fail(path, 'expected a theme colour, "palette:N" or a hex colour');
  }
  return v;
}

function expectNonNegative(v: unknown, path: string): number {
  const n = expectFiniteNumber(v, path);
  if (n < 0) fail(path, "expected a non-negative number");
  return n;
}

function validateShapeContent(raw: unknown, path: string): ShapeContent {
  const obj = expectObject(raw, path);
  return {
    form: expectEnum<ShapeForm>(obj.form, SHAPE_FORMS, `${path}.form`),
    fill: expectColor(obj.fill, `${path}.fill`),
    border: expectColor(obj.border, `${path}.border`),
    borderWidth: expectNonNegative(obj.borderWidth, `${path}.borderWidth`),
    radius: expectNonNegative(obj.radius, `${path}.radius`),
  };
}

function validateLineContent(raw: unknown, path: string): LineContent {
  const obj = expectObject(raw, path);
  const width = expectFiniteNumber(obj.width, `${path}.width`);
  if (width <= 0) fail(`${path}.width`, "expected a positive number");
  return {
    form: expectEnum<LineForm>(obj.form, LINE_FORMS, `${path}.form`),
    color: expectColor(obj.color, `${path}.color`),
    width,
  };
}

function validateTextRun(raw: unknown, path: string): TextRun {
  const obj = expectObject(raw, path);
  const run: TextRun = { text: expectString(obj.text, `${path}.text`) };
  if (obj.bold !== undefined) run.bold = expectBoolean(obj.bold, `${path}.bold`);
  if (obj.italic !== undefined) run.italic = expectBoolean(obj.italic, `${path}.italic`);
  if (obj.href !== undefined) {
    if (!isSafeHref(obj.href)) {
      fail(`${path}.href`, 'expected a safe URL ("http:", "https:", or "mailto:")');
    }
    run.href = obj.href;
  }
  return run;
}

function validateTextBlock(raw: unknown, path: string): TextBlock {
  const obj = expectObject(raw, path);
  const runsRaw = expectArray(obj.runs, `${path}.runs`);
  const runs = runsRaw.map((r, i) => validateTextRun(r, `${path}.runs[${i}]`));
  const align = obj.align === undefined ? undefined : expectEnum<TextAlign>(obj.align, TEXT_ALIGNS, `${path}.align`);

  if (obj.type === "paragraph" || obj.type === "listItem") {
    if (obj.level !== undefined) fail(`${path}.level`, `not allowed on a "${obj.type}" block`);
    return align !== undefined ? { type: obj.type, align, runs } : { type: obj.type, runs };
  }
  if (obj.type === "heading") {
    const level = obj.level;
    if (typeof level !== "number" || !HEADING_LEVELS.has(level)) {
      fail(`${path}.level`, "expected heading level 1, 2, or 3");
    }
    return align !== undefined
      ? { type: "heading", level: level as HeadingLevel, align, runs }
      : { type: "heading", level: level as HeadingLevel, runs };
  }
  fail(`${path}.type`, 'expected "paragraph", "heading", or "listItem"');
}

function validateTextContent(raw: unknown, path: string): TextContent {
  const obj = expectObject(raw, path);
  const blocksRaw = expectArray(obj.blocks, `${path}.blocks`);
  if (blocksRaw.length === 0) fail(`${path}.blocks`, "expected at least one text block");
  const content: TextContent = {
    blocks: blocksRaw.map((b, i) => validateTextBlock(b, `${path}.blocks[${i}]`)),
  };
  if (obj.color !== undefined) content.color = expectColor(obj.color, `${path}.color`);
  if (obj.background !== undefined) content.background = expectColor(obj.background, `${path}.background`);
  return content;
}

function validateImageContent(raw: unknown, path: string): ImageContent {
  const obj = expectObject(raw, path);
  const hasFileId = obj.fileId !== undefined;
  const hasSrc = obj.src !== undefined;
  if (hasFileId && hasSrc) fail(path, "expected either fileId or src, not both");
  if (!hasFileId && !hasSrc) fail(path, "expected either fileId or src");

  const fit = expectEnum<ImageFit>(obj.fit, IMAGE_FIT_SET, `${path}.fit`);
  const alt = expectString(obj.alt, `${path}.alt`);
  if (hasFileId) {
    const fileId = expectString(obj.fileId, `${path}.fileId`, true);
    if (!isImageFileId(fileId)) fail(`${path}.fileId`, "expected a valid file id (letters, digits, _ and -)");
    return { fileId, fit, alt };
  }
  const src = expectString(obj.src, `${path}.src`);
  if (!isImageDataUrl(src)) fail(`${path}.src`, "expected an embedded PNG, JPEG, WebP or GIF data URL (data:image/...;base64,...)");
  return { src, fit, alt };
}

function readCommonWidgetFlags(
  obj: Record<string, unknown>,
  target: Pick<Widget, "locked" | "groupId">,
  path: string,
): void {
  if (obj.locked !== undefined) {
    if (expectBoolean(obj.locked, `${path}.locked`)) target.locked = true;
  }
  if (obj.groupId !== undefined) {
    target.groupId = expectString(obj.groupId, `${path}.groupId`, true);
  }
}

function validateDecoration(obj: Record<string, unknown>, path: string): DecorationWidget {
  const kind = expectEnum<DecorationKind>(obj.kind, DECORATION_KINDS, `${path}.kind`);
  const decoration: DecorationWidget = {
    id: expectString(obj.id, `${path}.id`, true),
    kind,
    layout: validateWidgetLayout(obj.layout, `${path}.layout`),
  };
  if (obj.z !== undefined) {
    const z = expectFiniteNumber(obj.z, `${path}.z`);
    if (!Number.isInteger(z)) fail(`${path}.z`, "expected an integer");
    decoration.z = z;
  }
  readCommonWidgetFlags(obj, decoration, path);
  if (obj.text !== undefined) {
    if (kind !== "text") fail(`${path}.text`, `not allowed on a "${kind}" decoration`);
    decoration.text = validateTextContent(obj.text, `${path}.text`);
  }
  if (obj.shape !== undefined) {
    if (kind !== "shape") fail(`${path}.shape`, `not allowed on a "${kind}" decoration`);
    decoration.shape = validateShapeContent(obj.shape, `${path}.shape`);
  }
  if (obj.line !== undefined) {
    if (kind !== "line") fail(`${path}.line`, `not allowed on a "${kind}" decoration`);
    decoration.line = validateLineContent(obj.line, `${path}.line`);
  }
  if (obj.image !== undefined) {
    if (kind !== "image") fail(`${path}.image`, `not allowed on a "${kind}" decoration`);
    decoration.image = validateImageContent(obj.image, `${path}.image`);
  }
  return decoration;
}

const RELATIVE_PRESETS = new Set(DATE_PRESETS.filter(({ id }) => id !== "all").map(({ id }) => id));
/** Reports saved before presets always counted from today carry an anchor; it is accepted and dropped. */
const LEGACY_DATE_ANCHORS = new Set(["latest", "today"]);
const DELTA_DISPLAYS = new Set<DeltaDisplay>(["percent", "absolute", "both"]);
const TABLE_COMPARISON_DISPLAYS = new Set<TableComparisonDisplay>(["percent", "previousAndPercent", "deltaAndPercent"]);
const PIE_LABEL_POSITIONS = new Set<PieLabelPosition>(["outside", "inside"]);
const COMPARISON_MODES = new Set<ComparisonMode>(["previousPeriod", "previousYear", "previousFullYear"]);
const FILTER_CONDITION_OPS: ReadonlySet<string> = new Set<FilterConditionOp>([
  "equals",
  "contains",
  "startsWith",
  "regex",
  "isNull",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
]);
const SAVED_FILTER_MODES: ReadonlySet<string> = new Set<SavedFilter["mode"]>(["include", "exclude"]);
const SAVED_FILTER_MATCHES: ReadonlySet<string> = new Set<SavedFilter["match"]>(["all", "any"]);

function expectBoundValue(v: unknown, path: string): string | number {
  if (typeof v === "string") {
    if (v.length === 0) fail(path, "expected a non-empty string or finite number");
    return v;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail(path, "expected a finite number");
    return v;
  }
  fail(path, "expected a string or finite number");
}

function validateFilterCondition(raw: unknown, path: string): FilterCondition {
  const obj = expectObject(raw, path);
  const fieldId = expectString(obj.fieldId, `${path}.fieldId`, true);
  const op = expectEnum<FilterConditionOp>(obj.op, FILTER_CONDITION_OPS, `${path}.op`);

  switch (op) {
    case "equals": {
      const valuesRaw = expectArray(obj.values, `${path}.values`);
      if (valuesRaw.length === 0) fail(`${path}.values`, "expected a non-empty array");
      const values = valuesRaw.map((v, i) => validateScalarValue(v, `${path}.values[${i}]`));
      return { fieldId, op, values };
    }
    case "contains":
    case "startsWith":
    case "regex":
      return { fieldId, op, value: expectString(obj.value, `${path}.value`) };
    case "isNull":
      return { fieldId, op };
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return { fieldId, op, value: expectBoundValue(obj.value, `${path}.value`) };
    case "between": {
      const value = expectBoundValue(obj.value, `${path}.value`);
      const to = expectBoundValue(obj.to, `${path}.to`);
      if (typeof value !== typeof to) fail(`${path}.to`, `expected a ${typeof value} matching value`);
      return { fieldId, op, value, to };
    }
  }
}

function validateSavedFilter(raw: unknown, path: string, dataSourceIds: ReadonlySet<string>): SavedFilter {
  const obj = expectObject(raw, path);
  const id = expectString(obj.id, `${path}.id`, true);
  const name = expectString(obj.name, `${path}.name`);
  if (name.trim().length === 0) fail(`${path}.name`, "expected a non-empty string");
  const dataSourceId = expectString(obj.dataSourceId, `${path}.dataSourceId`, true);
  if (!dataSourceIds.has(dataSourceId)) fail(`${path}.dataSourceId`, `unknown data source "${dataSourceId}"`);
  const mode = expectEnum<SavedFilter["mode"]>(obj.mode, SAVED_FILTER_MODES, `${path}.mode`);
  const match = expectEnum<SavedFilter["match"]>(obj.match, SAVED_FILTER_MATCHES, `${path}.match`);
  const conditionsRaw = expectArray(obj.conditions, `${path}.conditions`);
  if (conditionsRaw.length > MAX_FILTER_CONDITIONS) {
    fail(`${path}.conditions`, `expected at most ${MAX_FILTER_CONDITIONS} conditions`);
  }
  const conditions = conditionsRaw.map((c, i) => validateFilterCondition(c, `${path}.conditions[${i}]`));
  return { id, name, dataSourceId, mode, match, conditions };
}

function validateSavedFilters(raw: unknown, path: string, dataSourceIds: ReadonlySet<string>): SavedFilter[] {
  const arr = expectArray(raw, path);
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  return arr.map((item, i) => {
    const itemPath = `${path}[${i}]`;
    const filter = validateSavedFilter(item, itemPath, dataSourceIds);
    if (seenIds.has(filter.id)) fail(`${itemPath}.id`, `duplicate filter id "${filter.id}"`);
    seenIds.add(filter.id);
    const nameKey = filter.name.trim().toLowerCase();
    if (seenNames.has(nameKey)) fail(`${itemPath}.name`, `duplicate filter name "${filter.name}"`);
    seenNames.add(nameKey);
    return filter;
  });
}

function validateFilterIds(raw: unknown, path: string, knownFilterIds: ReadonlySet<string>): string[] {
  const arr = expectArray(raw, path);
  return arr.map((item, i) => {
    const id = expectString(item, `${path}[${i}]`, true);
    if (!knownFilterIds.has(id)) fail(`${path}[${i}]`, `unknown filter "${id}"`);
    return id;
  });
}

function validateNamedPeriod(raw: unknown, path: string): NamedPeriod {
  const obj = expectObject(raw, path);
  const id = expectString(obj.id, `${path}.id`, true);
  const name = expectString(obj.name, `${path}.name`);
  if (name.trim().length === 0) fail(`${path}.name`, "expected a non-empty string");
  const from = expectString(obj.from, `${path}.from`, true);
  if (!isIsoDate(from)) fail(`${path}.from`, "expected an ISO date (YYYY-MM-DD)");
  const to = expectString(obj.to, `${path}.to`, true);
  if (!isIsoDate(to)) fail(`${path}.to`, "expected an ISO date (YYYY-MM-DD)");
  if (from > to) fail(path, "start date must be on or before end date");
  return { id, name, from, to };
}

function validateNamedPeriods(raw: unknown, path: string): NamedPeriod[] {
  const arr = expectArray(raw, path);
  if (arr.length > MAX_NAMED_PERIODS) {
    fail(path, `expected at most ${MAX_NAMED_PERIODS} named periods`);
  }
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  return arr.map((item, i) => {
    const itemPath = `${path}[${i}]`;
    const period = validateNamedPeriod(item, itemPath);
    if (seenIds.has(period.id)) fail(`${itemPath}.id`, `duplicate named period id "${period.id}"`);
    seenIds.add(period.id);
    const nameKey = period.name.trim().toLowerCase();
    if (seenNames.has(nameKey)) fail(`${itemPath}.name`, `duplicate named period name "${period.name}"`);
    seenNames.add(nameKey);
    return period;
  });
}

function validateWidgetDateRange(raw: unknown, path: string, knownPeriodIds: ReadonlySet<string>): WidgetDateRange {
  const obj = expectObject(raw, path);
  if (obj.kind === "relative") {
    const preset = expectEnum<Extract<WidgetDateRange, { kind: "relative" }>["preset"]>(obj.preset, RELATIVE_PRESETS, `${path}.preset`);
    if (obj.anchor !== undefined) expectEnum<"latest" | "today">(obj.anchor, LEGACY_DATE_ANCHORS, `${path}.anchor`);
    return { kind: "relative", preset };
  }
  if (obj.kind === "named") {
    const periodId = expectString(obj.periodId, `${path}.periodId`, true);
    if (!knownPeriodIds.has(periodId)) fail(`${path}.periodId`, `unknown named period "${periodId}"`);
    return { kind: "named", periodId };
  }
  if (obj.kind !== "fixed") fail(`${path}.kind`, "expected fixed, relative or named");
  const range: WidgetDateRange = { kind: "fixed" };
  for (const bound of ["from", "to"] as const) {
    if (obj[bound] === undefined) continue;
    const value = expectString(obj[bound], `${path}.${bound}`);
    if (!isIsoDate(value)) fail(`${path}.${bound}`, "expected an ISO date (YYYY-MM-DD)");
    range[bound] = value;
  }
  if (range.from && range.to && range.from > range.to) fail(path, "start date must be on or before end date");
  return range;
}

function validateWidget(
  raw: unknown,
  path: string,
  knownFilterIds: ReadonlySet<string>,
  parameterIdsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  knownPeriodIds: ReadonlySet<string>,
): Widget {
  const obj = expectObject(raw, path);
  if (obj.kind !== undefined && obj.type === undefined) {
    return validateDecoration(obj, path);
  }
  const widget: DataWidget = {
    id: expectString(obj.id, `${path}.id`, true),
    type: expectEnum<WidgetType>(obj.type, WIDGET_TYPES, `${path}.type`),
    dataSourceId: expectString(obj.dataSourceId, `${path}.dataSourceId`),
    layout: validateWidgetLayout(obj.layout, `${path}.layout`),
    query: validateQuerySpec(obj.query, `${path}.query`),
    style: obj.style === undefined ? {} : validateWidgetStyle(obj.style, `${path}.style`, knownPeriodIds),
  };

  if (obj.drill !== undefined) {
    widget.drill = validateDrillConfig(obj.drill, `${path}.drill`);
  }
  if (obj.crossFilter !== undefined) {
    widget.crossFilter = expectBoolean(obj.crossFilter, `${path}.crossFilter`);
  }
  if (obj.cascadeOptions !== undefined) {
    widget.cascadeOptions = expectBoolean(obj.cascadeOptions, `${path}.cascadeOptions`);
  }
  if (obj.targetWidgetIds !== undefined) {
    if (!isFilteringControl(widget.type)) {
      fail(`${path}.targetWidgetIds`, "only allowed on a filtering control");
    }
    const ids = expectArray(obj.targetWidgetIds, `${path}.targetWidgetIds`).map((v, i) =>
      expectString(v, `${path}.targetWidgetIds[${i}]`, true),
    );
    if (new Set(ids).size !== ids.length) fail(`${path}.targetWidgetIds`, "duplicate widget id");
    widget.targetWidgetIds = ids;
  }
  if (obj.defaultFilter !== undefined) {
    widget.defaultFilter = validateFilterClause(obj.defaultFilter, `${path}.defaultFilter`);
  }
  if (obj.defaultDateRange !== undefined) {
    const range = validateWidgetDateRange(obj.defaultDateRange, `${path}.defaultDateRange`, knownPeriodIds);
    if (range.kind === "fixed") fail(`${path}.defaultDateRange.kind`, "expected relative or named");
    widget.defaultDateRange = range;
  }
  if (obj.dateRangeDimension !== undefined) {
    widget.dateRangeDimension = expectString(obj.dateRangeDimension, `${path}.dateRangeDimension`, true);
  }
  if (obj.dateRange !== undefined) {
    widget.dateRange = validateWidgetDateRange(obj.dateRange, `${path}.dateRange`, knownPeriodIds);
  }
  if (obj.comparison !== undefined) {
    widget.comparison = expectEnum<ComparisonMode>(obj.comparison, COMPARISON_MODES, `${path}.comparison`);
  }
  if (obj.urlName !== undefined) {
    const urlName = expectString(obj.urlName, `${path}.urlName`, true);
    if (!isValidUrlName(urlName)) {
      fail(`${path}.urlName`, "expected lowercase letters, digits, underscores or hyphens, starting with a letter or digit");
    }
    widget.urlName = urlName;
  }
  if (obj.filterIds !== undefined) {
    widget.filterIds = validateFilterIds(obj.filterIds, `${path}.filterIds`, knownFilterIds);
  }
  if (obj.parameterId !== undefined) {
    const parameterId = expectString(obj.parameterId, `${path}.parameterId`, true);
    const sourceParams = parameterIdsBySource.get(widget.dataSourceId);
    if (!sourceParams?.has(parameterId)) {
      fail(`${path}.parameterId`, `unknown parameter "${parameterId}" on data source "${widget.dataSourceId}"`);
    }
    widget.parameterId = parameterId;
  }
  if (obj.optionalMetrics !== undefined) {
    if (!isChartType(widget.type) || chartMeta(widget.type).optionalMetrics !== true) {
      fail(`${path}.optionalMetrics`, `not allowed on a "${widget.type}" widget`);
    }
    const optionalRaw = expectArray(obj.optionalMetrics, `${path}.optionalMetrics`);
    if (optionalRaw.length > MAX_OPTIONAL_METRICS) {
      fail(`${path}.optionalMetrics`, `expected at most ${MAX_OPTIONAL_METRICS} optional metrics`);
    }
    widget.optionalMetrics = optionalRaw.map((m, i) => validateMetricRef(m, `${path}.optionalMetrics[${i}]`));
  }
  if (!supportsMetricCalculations(widget.type) && [...widget.query.metrics, ...(widget.optionalMetrics ?? [])].some((m) => m.showAs)) {
    fail(path, `metric calculations are not allowed on a "${widget.type}" widget`);
  }
  readCommonWidgetFlags(obj, widget, path);
  if (obj.reportControl !== undefined && expectBoolean(obj.reportControl, `${path}.reportControl`)) {
    if (!canBeReportControl(widget.type)) fail(`${path}.reportControl`, `a "${widget.type}" widget cannot be a report control`);
    if (widget.groupId !== undefined) fail(`${path}.reportControl`, "a report control cannot be in a group");
    widget.reportControl = true;
  }
  if (obj.hiddenPageIds !== undefined) {
    if (!widget.reportControl) fail(`${path}.hiddenPageIds`, "only allowed on a report control");
    const ids = expectArray(obj.hiddenPageIds, `${path}.hiddenPageIds`).map((v, i) => expectString(v, `${path}.hiddenPageIds[${i}]`, true));
    if (new Set(ids).size !== ids.length) fail(`${path}.hiddenPageIds`, "duplicate page id");
    if (ids.length > 0) widget.hiddenPageIds = ids;
  }
  if (obj.pageLayouts !== undefined) {
    if (!widget.reportControl) fail(`${path}.pageLayouts`, "only allowed on a report control");
    const raw = expectObject(obj.pageLayouts, `${path}.pageLayouts`);
    const entries = Object.entries(raw).map(([pageId, l]) => [pageId, validateWidgetLayout(l, `${path}.pageLayouts.${pageId}`)] as const);
    if (entries.length > 0) widget.pageLayouts = Object.fromEntries(entries);
  }

  return widget;
}

function validateReportControlPages(pages: Page[]): void {
  const pageIds = new Set(pages.map((p) => p.id));
  pages.forEach((page, pi) =>
    page.widgets.forEach((w, wi) => {
      if (!("type" in w) || !w.reportControl) return;
      const path = `pages[${pi}].widgets[${wi}]`;
      for (const id of w.hiddenPageIds ?? []) if (!pageIds.has(id)) fail(`${path}.hiddenPageIds`, `unknown page "${id}"`);
      for (const id of Object.keys(w.pageLayouts ?? {})) if (!pageIds.has(id)) fail(`${path}.pageLayouts`, `unknown page "${id}"`);
      if ((w.hiddenPageIds?.length ?? 0) >= pageIds.size) fail(`${path}.hiddenPageIds`, "a report control must show on at least one page");
    }),
  );
}

function validateControlTargets(pages: Page[]): void {
  const widgetsById = new Map<string, Widget>();
  for (const page of pages) {
    for (const w of page.widgets) widgetsById.set(w.id, w);
  }
  pages.forEach((page, pi) =>
    page.widgets.forEach((w, wi) => {
      if (!("type" in w) || w.targetWidgetIds === undefined) return;
      const path = `pages[${pi}].widgets[${wi}].targetWidgetIds`;
      for (const id of w.targetWidgetIds) {
        if (id === w.id) fail(path, "a control cannot target itself");
        const target = widgetsById.get(id);
        if (!target) fail(path, `unknown widget "${id}"`);
        if (!("type" in target) || !canReceiveControlFilter(target.type)) fail(path, `widget "${id}" cannot be filtered by a control`);
        if (target.dataSourceId !== w.dataSourceId) fail(path, `widget "${id}" uses a different data source`);
      }
    }),
  );
}

function validatePage(
  raw: unknown,
  path: string,
  knownFilterIds: ReadonlySet<string>,
  parameterIdsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  knownPeriodIds: ReadonlySet<string>,
): Page {
  const obj = expectObject(raw, path);
  const widgetsRaw = obj.widgets === undefined ? [] : expectArray(obj.widgets, `${path}.widgets`);
  const page: Page = {
    id: expectString(obj.id, `${path}.id`, true),
    name: expectString(obj.name, `${path}.name`),
    widgets: widgetsRaw.map((w, i) => validateWidget(w, `${path}.widgets[${i}]`, knownFilterIds, parameterIdsBySource, knownPeriodIds)),
  };
  if (obj.filterIds !== undefined) {
    page.filterIds = validateFilterIds(obj.filterIds, `${path}.filterIds`, knownFilterIds);
  }
  if (obj.hidden !== undefined) {
    if (expectBoolean(obj.hidden, `${path}.hidden`)) page.hidden = true;
  }
  // A singleton groupId (< 2 widgets on the page) is tolerated and ignored so hand-edited or partially pruned files still open.
  return page;
}

export function migrate(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    fail("", "Report must be a JSON object");
  }

  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    fail("version", "expected an integer version number");
  }

  if (version > CURRENT_VERSION) {
    fail(
      "version",
      `unsupported report version ${version} (latest supported is ${CURRENT_VERSION})`,
    );
  }

  if (version < 1) {
    fail("version", `invalid report version ${version}`);
  }

  let current: Record<string, unknown> = raw;
  let v = version;
  while (v < CURRENT_VERSION) {
    const step = MIGRATIONS[v];
    if (!step) {
      fail("version", `no migration path from version ${v} to ${v + 1}`);
    }
    current = step(current);
    v += 1;
  }

  return current;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const k of keys) {
      const v = obj[k];
      if (v !== undefined) {
        sorted[k] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export function serializeReport(report: Report): string {
  return `${JSON.stringify(canonicalize(report), null, 2)}\n`;
}

export function parseReport(json: string): ParseReportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON: ${message}` };
  }

  try {
    const migrated = migrate(raw);
    const id = expectString(migrated.id, "id", true);
    const name = expectString(migrated.name, "name");
    const dataSourcesRaw = expectArray(migrated.dataSources, "dataSources");
    const pagesRaw = expectArray(migrated.pages, "pages");

    const seenParameterIds = new Set<string>();
    const dataSources = dataSourcesRaw.map((ds, i) =>
      validateDataSource(ds, `dataSources[${i}]`, seenParameterIds),
    );
    const dataSourceIds = new Set(dataSources.map((ds) => ds.id));
    const parameterIdsBySource = new Map(
      dataSources.map((ds) => [ds.id, new Set(ds.parameters?.map((p) => p.id) ?? [])]),
    );
    const filters =
      migrated.filters === undefined
        ? undefined
        : validateSavedFilters(migrated.filters, "filters", dataSourceIds);
    const knownFilterIds = new Set(filters?.map((f) => f.id) ?? []);
    const namedPeriods =
      migrated.namedPeriods === undefined
        ? undefined
        : validateNamedPeriods(migrated.namedPeriods, "namedPeriods");
    const knownPeriodIds = new Set(namedPeriods?.map((p) => p.id) ?? []);
    const pages = pagesRaw.map((p, i) => validatePage(p, `pages[${i}]`, knownFilterIds, parameterIdsBySource, knownPeriodIds));
    validateReportControlPages(pages);
    validateControlTargets(pages);
    const theme =
      migrated.theme === undefined
        ? cloneDefaultTheme()
        : validateTheme(migrated.theme, "theme");

    const report: Report = {
      version: CURRENT_VERSION,
      id,
      name,
      dataSources,
      pages,
      theme,
    };
    if (migrated.layout !== undefined) {
      report.layout = validateReportLayout(migrated.layout, "layout");
    }
    if (migrated.calendar !== undefined) {
      report.calendar = validateCalendar(migrated.calendar, "calendar");
    }
    if (filters !== undefined) {
      report.filters = filters;
    }
    if (migrated.filterIds !== undefined) {
      report.filterIds = validateFilterIds(migrated.filterIds, "filterIds", knownFilterIds);
    }
    if (namedPeriods !== undefined) {
      report.namedPeriods = namedPeriods;
    }

    return { ok: true, report };
  } catch (err) {
    if (err instanceof ValidationError) {
      return { ok: false, error: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}
