import type { CalendarSettings, Field, NamedPeriod, NumericRange, ScalarValue, SortSpec, Theme, DataWidget } from "../document/types";
import type { QueryResult } from "../query/result";
import type { ComparisonStatus } from "../query/comparisonSpec";
import type { ChartQueryBundle, SparklineMeta } from "../query/widgetQueryBundle";

// Renderers are pure presentation: they never query and never touch stores. `result.columns` are aliases d0..dN then
// m0..mN, matching widget.query.dimensions / metrics.
export type ChartRendererProps = Omit<ChartQueryBundle<QueryResult>, "main"> & {
  widget: DataWidget;
  result: QueryResult;
  comparisonStatus?: ComparisonStatus;
  sparklineMeta?: SparklineMeta;
  // A metric with fieldId "*" has a null field.
  dimensionFields: (Field | null)[];
  metricFields: (Field | null)[];
  metricLabels: string[];
  theme: Theme;
  calendar?: Partial<CalendarSettings>;
  namedPeriods?: readonly NamedPeriod[];
  selectedValues: ScalarValue[];
  selectedRange?: NumericRange | null;
  // `value` is the d0 value exactly as in result.rows (do not reformat it). Charts with `CHART_META[type].cellFilter`
  // pass the clicked element's d1 value as `second`, which filters by both dimensions as one entry.
  onElementClick?: (value: ScalarValue, additive: boolean, second?: ScalarValue) => void;
  onElementRangeClick?: (range: NumericRange) => void;
  // Renderers must preventDefault the native menu only when this is defined. Not called for non-data elements (the pie
  // "Other" slice, empty plot area).
  onElementContextMenu?: (value: ScalarValue, clientX: number, clientY: number, breakdown?: ScalarValue) => void;
  /** Returns false when it has nothing to offer there, which leaves the browser's own menu. */
  onElementRangeContextMenu?: (range: NumericRange, clientX: number, clientY: number, breakdown?: ScalarValue) => boolean;
  sort?: SortSpec[];
  onHeaderSort?: (column: string, additive: boolean) => void;
  page?: number;
  onPageChange?: (page: number) => void;
  /** Pivot groups opened or closed against the widget's default, by `pivotGroupKey`. */
  pivotToggled?: readonly string[];
  onPivotToggle?: (key: string) => void;
  width: number;
  height: number;
};
