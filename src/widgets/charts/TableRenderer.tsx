import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  metaHelper,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Field, Granularity, NumberFormatSettings, ScalarValue, SortSpec, Theme, WidgetStyle } from "../../document/types";
import type { DeltaTone } from "../delta";
import { dimensionLabel, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import { displayUrl, safeImageSrc, safeLinkHref } from "../linkCells";
import { semanticOf } from "../../document/fieldSemantics";
import {
  comparisonColumnDefs,
  formatComparisonCell,
  type TableComparisonColumnKind,
} from "../tableComparison";
import type { ChartRendererProps } from "../types";
import { gridLineColor, isDarkColor, resolvePalette, withAlpha } from "./color";
import { compileTableFormatting } from "./conditionalFormatting";
import { compileHeatmaps, paintOverHeat } from "./heatmap";
import {
  clampRowIndex,
  computeRowScrollTop,
  nextRowIndexForKey,
  resolveRovingTabStopIndex,
} from "./interaction";
import { measureTextWidth } from "./measure";
import { describeTablePage, type TablePageView } from "./tablePager";
import {
  isValueSelected,
  labelMetrics,
  resolveColumnIndex,
  toNumericValue,
} from "./options";
import { SuppressionNote } from "./SuppressionNote";

const MIN_ROW_HEIGHT = 30;
const DEFAULT_ROW_HEIGHT = 34;
const MAX_ROW_HEIGHT = 36;
const IMAGE_ROW_HEIGHT = 56;
const IMAGE_COLUMN_WIDTH = 72;
const HEADER_HEIGHT = 36;
const HEADER_BORDER = 1;
const HEADER_TOTAL_HEIGHT = HEADER_HEIGHT + HEADER_BORDER;
const PAGER_HEIGHT = 32;
const TOTALS_ROW_HEIGHT = 34;
const TOTALS_ROW_BORDER = 1;
const TOTALS_ROW_OUTER_HEIGHT = TOTALS_ROW_HEIGHT + TOTALS_ROW_BORDER;
const NOTE_HEIGHT = 26;
const CELL_PAD_X = 10;
const HEADER_SORT_SPACE = 24;
const MIN_METRIC_WIDTH = 64;
const MAX_METRIC_WIDTH = 240;
const MIN_DIM_FLOOR = 60;
const MIN_DIM_CAP = 76;
const MAX_DIM_PREF_WIDTH = 220;
const MAX_SCROLLED_DIM_WIDTH = 140;
const VSCROLL_RESERVE = 14;
const SAMPLE_LIMIT = 80;

// A whole number of rows fits `bodyHeight`, so the last visible row's inline metric bar is never clipped.
export function computeTableRowHeight(bodyHeight: number, images = false): {
  rowHeight: number;
  visibleRows: number;
} {
  // A table with an image column uses taller rows so thumbnails are recognisable.
  if (images) {
    return { rowHeight: IMAGE_ROW_HEIGHT, visibleRows: Number.isFinite(bodyHeight) ? Math.max(0, Math.floor(bodyHeight / IMAGE_ROW_HEIGHT)) : 0 };
  }
  if (!Number.isFinite(bodyHeight) || bodyHeight < MIN_ROW_HEIGHT) {
    return { rowHeight: DEFAULT_ROW_HEIGHT, visibleRows: 0 };
  }
  const minCount = Math.max(1, Math.ceil(bodyHeight / MAX_ROW_HEIGHT));
  const maxCount = Math.max(1, Math.floor(bodyHeight / MIN_ROW_HEIGHT));

  if (minCount <= maxCount) {
    let bestCount = minCount;
    let bestHeight = Math.floor(bodyHeight / minCount);
    let bestScore = Number.POSITIVE_INFINITY;
    for (let count = minCount; count <= maxCount; count++) {
      const h = Math.floor(bodyHeight / count);
      if (h < MIN_ROW_HEIGHT || h > MAX_ROW_HEIGHT) continue;
      const remainder = bodyHeight - count * h;
      const distFromDefault = Math.abs(h - DEFAULT_ROW_HEIGHT);
      const score = distFromDefault * 2 + remainder * 0.5;
      if (score < bestScore) {
        bestScore = score;
        bestCount = count;
        bestHeight = h;
      }
    }
    return { rowHeight: bestHeight, visibleRows: bestCount };
  }

  const visibleRows = Math.max(1, Math.floor(bodyHeight / DEFAULT_ROW_HEIGHT));
  return { rowHeight: DEFAULT_ROW_HEIGHT, visibleRows };
}

export type TableColumnSpec = {
  id: string;
  colIdx: number;
  label: string;
  ariaLabel?: string;
  kind: "dimension" | "metric" | TableComparisonColumnKind;
  field: Field | null;
  granularity?: Granularity;
  fiscalYearStartMonth?: number;
  isNumeric: boolean;
  metricIndex: number;
  format?: NumberFormatSettings;
  currentColIdx?: number;
  previousColIdx?: number;
};

const TABLE_FEATURES = tableFeatures({
  rowSortingFeature,
  columnMeta: metaHelper<TableColumnSpec>(),
});

function cellKind(spec: TableColumnSpec): "text" | "url" | "image" {
  if (spec.kind !== "dimension" || !spec.field) return "text";
  const s = semanticOf(spec.field);
  return s === "url" || s === "image" ? s : "text";
}

function dimensionCellText(raw: unknown, spec: TableColumnSpec): string {
  const kind = cellKind(spec);
  if (kind === "image") return "";
  if (kind === "url") {
    const href = safeLinkHref(raw);
    if (href) return displayUrl(href);
  }
  return formatDimensionValue(raw, spec.field, spec.granularity, spec.fiscalYearStartMonth);
}

// Falls back to a quiet placeholder, never the browser's broken-image icon.
function TableImage({ src, alt, size, theme }: { src: string | null; alt: string; size: number; theme: Theme }) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  if (!src || brokenSrc === src) {
    return (
      <span
        role="img"
        aria-label={alt ? `${alt} (image unavailable)` : "Image unavailable"}
        style={{ display: "inline-flex", width: size, height: size, borderRadius: 4, backgroundColor: withAlpha(theme.mutedText, 0.12) }}
      />
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setBrokenSrc(src)}
      style={{ display: "block", maxWidth: "100%", height: size, objectFit: "contain", borderRadius: 4 }}
    />
  );
}

function isComparisonKind(kind: TableColumnSpec["kind"]): kind is TableComparisonColumnKind {
  return kind === "comparison-prev" || kind === "comparison-delta" || kind === "comparison-pct";
}

function toneColor(tone: DeltaTone, theme: Theme): string {
  return tone === "positive" ? theme.positive : tone === "negative" ? theme.negative : theme.mutedText;
}

export type TableColumnLayout = {
  gridTemplateColumns: string;
  needsHorizontalScroll: boolean;
  totalScrollWidth: number;
};

export function computeTableColumnLayout(params: {
  columnSpecs: TableColumnSpec[];
  rows: unknown[][];
  totalsRow?: unknown[] | null;
  totalsColumns?: string[];
  style: WidgetStyle;
  theme: Theme;
  width: number;
  height: number;
}): TableColumnLayout {
  const { columnSpecs, rows, totalsRow, totalsColumns, style, theme, width, height } = params;
  if (columnSpecs.length === 0) {
    return { gridTemplateColumns: "1fr", needsHorizontalScroll: false, totalScrollWidth: 0 };
  }

  const headerFont = `600 11px ${theme.fontFamily}`;
  const cellFont = `400 12px ${theme.fontFamily}`;
  // Measure metric values at bold (600) weight so selected rows (fontWeight: 600) never clip.
  const metricCellFont = `600 12px ${theme.fontFamily}`;

  // Sample rows evenly for O(1) measurement even on 10k+ rows.
  const sampleCount = Math.min(rows.length, SAMPLE_LIMIT);
  const stride = sampleCount > 0 ? Math.max(1, Math.floor(rows.length / sampleCount)) : 1;

  const sizes = columnSpecs.map((spec, specIdx) => {
    const headerW =
      measureTextWidth(spec.label, headerFont, 11, { bold: true }) +
      CELL_PAD_X * 2 +
      HEADER_SORT_SPACE;

    let maxCellW = 0;
    const isFixedNumeric = spec.kind !== "dimension";
    for (let i = 0; i < rows.length; i += stride) {
      const row = rows[i]!;
      const formatted = isComparisonKind(spec.kind)
        ? formatComparisonCell(
            spec.kind,
            row[spec.currentColIdx!],
            row[spec.previousColIdx!],
            spec.field,
            spec.format ?? style,
          ).text
        : spec.kind === "metric"
          ? formatMetricValue(row[spec.colIdx], spec.field, spec.format ?? style)
          : dimensionCellText(row[spec.colIdx], spec);
      const w =
        measureTextWidth(
          formatted,
          isFixedNumeric ? metricCellFont : cellFont,
          12,
          { bold: isFixedNumeric, tabularNums: spec.isNumeric },
        ) +
        CELL_PAD_X * 2 +
        (isFixedNumeric ? 6 : 2);
      if (w > maxCellW) maxCellW = w;
    }

    if (totalsRow) {
      if (spec.kind === "metric") {
        const totalsIdx = resolveColumnIndex(totalsColumns ?? [], spec.id, spec.metricIndex);
        const formattedTotal = formatMetricValue(totalsRow[totalsIdx], spec.field, spec.format ?? style);
        const totalW =
          measureTextWidth(formattedTotal, metricCellFont, 12, { bold: true, tabularNums: true }) +
          CELL_PAD_X * 2 +
          6;
        if (totalW > maxCellW) maxCellW = totalW;
      } else if (isComparisonKind(spec.kind)) {
        const curIdx = resolveColumnIndex(totalsColumns ?? [], `m${spec.metricIndex}`, -1);
        const prevIdx = resolveColumnIndex(totalsColumns ?? [], `m${spec.metricIndex}_prev`, -1);
        if (curIdx >= 0 && prevIdx >= 0) {
          const formattedTotal = formatComparisonCell(
            spec.kind,
            totalsRow[curIdx],
            totalsRow[prevIdx],
            spec.field,
            spec.format ?? style,
          ).text;
          const totalW =
            measureTextWidth(formattedTotal, metricCellFont, 12, { bold: true, tabularNums: true }) +
            CELL_PAD_X * 2 +
            6;
          if (totalW > maxCellW) maxCellW = totalW;
        }
      } else if (specIdx === 0) {
        const labelW =
          measureTextWidth("Total", metricCellFont, 12, { bold: true }) + CELL_PAD_X * 2 + 2;
        if (labelW > maxCellW) maxCellW = labelW;
      }
    }

    if (cellKind(spec) === "image") {
      const w = Math.max(IMAGE_COLUMN_WIDTH, Math.min(headerW, MAX_SCROLLED_DIM_WIDTH));
      return { kind: spec.kind, minW: w, prefW: w, scrollW: w };
    }

    if (isFixedNumeric) {
      const contentW = Math.ceil(
        Math.max(MIN_METRIC_WIDTH, Math.min(MAX_METRIC_WIDTH, Math.max(headerW, maxCellW))),
      );
      return { kind: spec.kind, minW: contentW, prefW: contentW, scrollW: contentW };
    }

    const prefW = Math.ceil(
      Math.max(MIN_DIM_FLOOR, Math.min(MAX_DIM_PREF_WIDTH, Math.max(headerW, maxCellW))),
    );
    const minW = Math.max(MIN_DIM_FLOOR, Math.min(prefW, MIN_DIM_CAP));
    const scrollW = Math.max(minW, Math.min(prefW, MAX_SCROLLED_DIM_WIDTH));
    return { kind: spec.kind, minW, prefW, scrollW };
  });

  const totalsRowH = totalsRow ? TOTALS_ROW_OUTER_HEIGHT : 0;
  const bodyH = Math.max(0, height - HEADER_TOTAL_HEIGHT - totalsRowH);
  const { rowHeight } = computeTableRowHeight(bodyH, columnSpecs.some((spec) => cellKind(spec) === "image"));
  const hasVerticalScroll = rows.length * rowHeight > bodyH;
  const availW = Math.max(0, width - (hasVerticalScroll ? VSCROLL_RESERVE : 0));
  const totalMinW = sizes.reduce((acc, s) => acc + s.minW, 0);
  const needsHorizontalScroll = columnSpecs.length > 1 && totalMinW > availW;

  if (needsHorizontalScroll) {
    const totalScrollWidth = sizes.reduce((acc, s) => acc + s.scrollW, 0);
    const tracks = sizes.map((s) => `${s.scrollW}px`).join(" ");
    return {
      gridTemplateColumns: tracks,
      needsHorizontalScroll: true,
      totalScrollWidth,
    };
  }

  const hasDims = sizes.some((s) => s.kind === "dimension");
  const tracks = sizes
    .map((s) => {
      if (s.kind !== "dimension") {
        return hasDims ? `${s.minW}px` : `minmax(${s.minW}px, ${s.prefW}fr)`;
      }
      return `minmax(${s.minW}px, ${s.prefW}fr)`;
    })
    .join(" ");

  return {
    gridTemplateColumns: tracks,
    needsHorizontalScroll: false,
    totalScrollWidth: totalMinW,
  };
}

function SortIndicator({
  direction,
  priority,
  color,
  mutedColor,
}: {
  direction: false | "asc" | "desc";
  priority: number | null;
  color: string;
  mutedColor: string;
}) {
  if (!direction) {
    return (
      <svg
        width="10"
        height="10"
        viewBox="0 0 10 10"
        aria-hidden="true"
        style={{ flexShrink: 0, opacity: 0.35 }}
      >
        <path d="M5 1.5L7.8 4.3H2.2L5 1.5Z" fill={mutedColor} />
        <path d="M5 8.5L2.2 5.7H7.8L5 8.5Z" fill={mutedColor} />
      </svg>
    );
  }
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        flexShrink: 0,
      }}
    >
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        {direction === "asc" ? (
          <path d="M5 2L8.2 6.5H1.8L5 2Z" fill={color} />
        ) : (
          <path d="M5 8L1.8 3.5H8.2L5 8Z" fill={color} />
        )}
      </svg>
      {priority !== null && (
        <span
          data-sort-priority={priority}
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            minWidth: 14,
            height: 14,
            padding: "0 3px",
            borderRadius: 999,
            backgroundColor: withAlpha(color, 0.16),
            color,
            fontSize: 9,
            fontWeight: 700,
            lineHeight: 1,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {priority}
        </span>
      )}
    </span>
  );
}

function describePager(pageSize: number | undefined, rowCount: ChartRendererProps["rowCount"], page: number): TablePageView | null {
  const total = rowCount?.rows[0]?.[0];
  if (pageSize === undefined || typeof total !== "number") return null;
  return describeTablePage({ page, pageSize, total });
}

function buildColumnSpecs({
  widget,
  columns,
  dimensionFields,
  metricFields,
  metricLabels,
  hasComparison,
  fiscalYearStartMonth,
}: Pick<ChartRendererProps, "widget" | "dimensionFields" | "metricFields" | "metricLabels"> & {
  columns: string[];
  hasComparison: boolean;
  fiscalYearStartMonth: number | undefined;
}): TableColumnSpec[] {
  const specs: TableColumnSpec[] = [];
  for (let i = 0; i < widget.query.dimensions.length; i++) {
    const dimRef = widget.query.dimensions[i]!;
    const field = dimensionFields[i] ?? null;
    const alias = `d${i}`;
    const colIdx = resolveColumnIndex(columns, alias, i);
    specs.push({
      id: alias,
      colIdx,
      label: dimensionLabel(dimRef, field),
      kind: "dimension",
      field,
      granularity: dimRef.granularity,
      fiscalYearStartMonth,
      isNumeric: field?.type === "number",
      metricIndex: -1,
    });
  }
  for (let i = 0; i < widget.query.metrics.length; i++) {
    const field = metricFields[i] ?? null;
    const alias = `m${i}`;
    const colIdx = resolveColumnIndex(columns, alias, widget.query.dimensions.length + i);
    const label = metricLabels[i] ?? alias;
    const format = resolveMetricFormat(widget.query.metrics[i], field, widget.style);
    specs.push({
      id: alias,
      colIdx,
      label,
      kind: "metric",
      field,
      isNumeric: true,
      metricIndex: i,
      format,
    });
    if (hasComparison) {
      const prevColIdx = resolveColumnIndex(columns, `${alias}_prev`, -1);
      if (prevColIdx >= 0) {
        for (const comp of comparisonColumnDefs(widget.style.comparisonDisplay, i, label)) {
          const compColIdx = resolveColumnIndex(columns, comp.id, -1);
          if (compColIdx < 0) continue;
          specs.push({
            id: comp.id,
            colIdx: compColIdx,
            label: comp.label,
            ariaLabel: comp.ariaLabel,
            kind: comp.kind,
            field,
            isNumeric: true,
            metricIndex: i,
            format,
            currentColIdx: colIdx,
            previousColIdx: prevColIdx,
          });
        }
      }
    }
  }
  return specs;
}

/** The largest positive value in each metric column, which scales its inline bars. */
function metricMaxima(columnSpecs: TableColumnSpec[], rows: unknown[][]): Map<string, number> {
  const maxMap = new Map<string, number>();
  const metricCols = columnSpecs.filter((c) => c.kind === "metric");
  if (metricCols.length === 0) return maxMap;
  for (const col of metricCols) maxMap.set(col.id, 0);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    for (let c = 0; c < metricCols.length; c++) {
      const col = metricCols[c]!;
      const v = toNumericValue(row[col.colIdx]);
      if (v !== null && v > (maxMap.get(col.id) ?? 0)) {
        maxMap.set(col.id, v);
      }
    }
  }
  return maxMap;
}

function sortingState(sort: SortSpec[], columnSpecs: TableColumnSpec[]): SortingState {
  const validColIds = new Set(columnSpecs.map((c) => c.id));
  const seen = new Set<string>();
  const out: SortingState = [];
  for (const s of sort) {
    if (validColIds.has(s.column) && !seen.has(s.column)) {
      seen.add(s.column);
      out.push({ id: s.column, desc: s.dir === "desc" });
    }
  }
  return out;
}

// The virtualizer changes in place, so memoized reads of it would go stale. Only this hook opts out of React Compiler;
// callers get fresh values each render and stay compiled.
function useRowVirtualizer(count: number, rowHeight: number, scrollRef: RefObject<HTMLDivElement | null>) {
  "use no memo";
  // oxlint-disable-next-line react/incompatible-library -- @tanstack/react-virtual returns unmemoizable functions
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer, rowHeight]);

  return {
    virtualItems: virtualizer.getVirtualItems(),
    totalHeight: virtualizer.getTotalSize(),
    scrollOffset: virtualizer.scrollOffset ?? 0,
    scrollToOffset: virtualizer.scrollToOffset,
  };
}

type P = ChartRendererProps;

// Derived from the result and style alone, in a hook of its own: React Compiler can't cache values that TableRenderer
// passes to calls after its later hooks, and the cell renderers must keep their identity or every cell remounts.
function useTableModel(
  widget: P["widget"],
  result: P["result"],
  comparisonStatus: P["comparisonStatus"],
  dimensionFields: P["dimensionFields"],
  metricFields: P["metricFields"],
  metricLabels: P["metricLabels"],
  theme: P["theme"],
  calendar: P["calendar"],
  sort: P["sort"],
) {
  "use memo";
  const dimCount = widget.query.dimensions.length;
  const d0Col = resolveColumnIndex(result.columns, "d0", 0);
  const resolvedMetricLabels = labelMetrics(widget.query.metrics, metricFields, metricLabels);

  const hasComparison =
    widget.comparison !== undefined &&
    comparisonStatus?.state === "on" &&
    widget.query.metrics.length > 0 &&
    result.columns.includes("m0_prev");
  const suppression =
    widget.comparison !== undefined && comparisonStatus?.state === "suppressed"
      ? comparisonStatus
      : null;

  const columnSpecs = buildColumnSpecs({
    widget,
    columns: result.columns,
    dimensionFields,
    metricFields,
    metricLabels: resolvedMetricLabels,
    hasComparison,
    fiscalYearStartMonth: calendar?.fiscalYearStartMonth,
  });

  const formatRow = compileTableFormatting(widget.style.conditionalFormatting, widget.query, columnSpecs, theme);

  // Scale bounds come from the body rows only; the totals row is rendered separately and never scanned.
  const heatmap = compileHeatmaps(widget.style.heatmaps, widget.query, columnSpecs, result.rows, theme);

  const metricMaxByColId = metricMaxima(columnSpecs, result.rows);

  const palette = resolvePalette(theme, widget.style.color);
  const darkSurface = isDarkColor(theme.surface);
  const rowBorderColor = gridLineColor(theme);

  const columns: ColumnDef<typeof TABLE_FEATURES, unknown[]>[] = columnSpecs.map((spec) => ({
    id: spec.id,
    accessorFn: (row) => row[spec.colIdx],
    header: spec.label,
    meta: spec,
    cell: (ctx) => {
      if (isComparisonKind(spec.kind)) {
        const row = ctx.row.original;
        const comp = formatComparisonCell(
          spec.kind,
          row[spec.currentColIdx!],
          row[spec.previousColIdx!],
          spec.field,
          spec.format ?? widget.style,
        );
        const isDelta = spec.kind !== "comparison-prev";
        const color = isDelta ? toneColor(comp.tone, theme) : theme.mutedText;
        return (
          <div
            title={comp.tooltip}
            data-col-id={spec.id}
            data-tone={isDelta ? comp.tone : undefined}
            style={{
              position: "relative",
              width: "100%",
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              padding: `0 ${CELL_PAD_X}px`,
              boxSizing: "border-box",
              overflow: "hidden",
            }}
          >
            <span
              style={{
                position: "relative",
                zIndex: 1,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                fontVariantNumeric: "tabular-nums",
                fontWeight: isDelta && comp.tone !== "neutral" ? 600 : undefined,
                color: `var(--qc-rule-text, ${color})`,
              }}
            >
              {comp.text}
            </span>
          </div>
        );
      }

      const raw = ctx.getValue();
      const isNull = raw === null || raw === undefined;
      const kind = cellKind(spec);
      if (kind === "image" && !isNull) {
        const row = ctx.row.original;
        const altSpec = columnSpecs.find((c) => c.kind === "dimension" && c !== spec && c.field?.type === "text" && cellKind(c) === "text");
        const alt = altSpec ? dimensionCellText(row[altSpec.colIdx], altSpec) : "";
        const src = safeImageSrc(raw);
        const image = <TableImage src={src} alt={alt} size={IMAGE_ROW_HEIGHT - 10} theme={theme} />;
        return (
          <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", padding: `0 ${CELL_PAD_X}px`, boxSizing: "border-box", overflow: "hidden" }}>
            {src ? (
              <a
                href={src}
                target="_blank"
                rel="noopener noreferrer"
                title={src}
                className="qc-nodrag"
                // Opening the image is the click; it never also cross-filters the row.
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
                style={{ display: "flex", maxWidth: "100%" }}
              >
                {image}
              </a>
            ) : (
              image
            )}
          </div>
        );
      }
      const href = kind === "url" ? safeLinkHref(raw) : null;
      const formatted =
        spec.kind === "metric"
          ? formatMetricValue(raw, spec.field, spec.format ?? widget.style)
          : dimensionCellText(raw, spec);
      if (href) {
        return (
          <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", padding: `0 ${CELL_PAD_X}px`, boxSizing: "border-box", overflow: "hidden" }}>
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              title={href}
              className="qc-nodrag"
              // Following the link is the click; it never also cross-filters the row.
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
              style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: theme.accent, textDecoration: "underline", textUnderlineOffset: 2 }}
            >
              {formatted}
            </a>
          </div>
        );
      }

      let barWidthPct = 0;
      if (spec.kind === "metric" && !isNull && !heatmap?.hasColumn(spec.id)) {
        const num = toNumericValue(raw);
        const maxVal = metricMaxByColId.get(spec.id) ?? 0;
        if (num !== null && num > 0 && maxVal > 0) {
          barWidthPct = Math.min(100, (num / maxVal) * 100);
        }
      }

      const barColor =
        spec.metricIndex >= 0
          ? (palette[spec.metricIndex % palette.length] ?? theme.accent)
          : theme.accent;

      return (
        <div
          title={formatted}
          style={{
            position: "relative",
            width: "100%",
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: spec.isNumeric ? "flex-end" : "flex-start",
            padding: barWidthPct > 0 ? `0 ${CELL_PAD_X}px 3px` : `0 ${CELL_PAD_X}px`,
            boxSizing: "border-box",
            overflow: "hidden",
          }}
        >
          {barWidthPct > 0 && (
            <div
              aria-hidden="true"
              style={{
                position: "absolute",
                left: 6,
                right: 6,
                bottom: 4,
                height: 3,
                borderRadius: 2,
                overflow: "hidden",
                backgroundColor: withAlpha(barColor, darkSurface ? 0.14 : 0.08),
                pointerEvents: "none",
              }}
            >
              <div
                style={{
                  width: `${barWidthPct.toFixed(1)}%`,
                  height: "100%",
                  borderRadius: 2,
                  backgroundColor: withAlpha(barColor, darkSurface ? 0.65 : 0.55),
                }}
              />
            </div>
          )}
          <span
            style={{
              position: "relative",
              zIndex: 1,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              fontVariantNumeric: spec.isNumeric ? "tabular-nums" : undefined,
              color: isNull ? `var(--qc-rule-text, ${theme.mutedText})` : "inherit",
              fontStyle: isNull ? "italic" : undefined,
              opacity: isNull ? "var(--qc-rule-text-opacity, 0.75)" : 1,
            }}
          >
            {formatted}
          </span>
        </div>
      );
    },
  }));

  const sorting = sortingState(sort ?? widget.query.sort, columnSpecs);
  return { dimCount, d0Col, suppression, columnSpecs, formatRow, heatmap, darkSurface, rowBorderColor, columns, sorting };
}

// Text measurement over sampled rows; its own hook so hover re-renders don't redo it (see useTableModel).
function useColumnLayout(
  columnSpecs: TableColumnSpec[],
  rows: unknown[][],
  totalsRow: unknown[] | null,
  totalsColumns: string[] | undefined,
  style: WidgetStyle,
  theme: Theme,
  width: number,
  height: number,
) {
  "use memo";
  return computeTableColumnLayout({ columnSpecs, rows, totalsRow, totalsColumns, style, theme, width, height });
}

export function TableRenderer(props: ChartRendererProps) {
  const {
    widget,
    result,
    totals,
    comparisonStatus,
    dimensionFields,
    metricFields,
    metricLabels,
    theme,
    calendar,
    selectedValues,
    onElementClick,
    onElementContextMenu,
    sort,
    onHeaderSort,
    rowCount,
    page = 0,
    onPageChange,
    width,
    height: outerHeight,
  } = props;
  const pagerView = describePager(widget.style.pageSize, rowCount, page);
  const pagerH = pagerView ? PAGER_HEIGHT : 0;
  const height = Math.max(0, outerHeight - pagerH);

  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [isScrolledX, setIsScrolledX] = useState(false);
  const [activeRowIndex, setActiveRowIndex] = useState(0);
  const [focusedRowIndex, setFocusedRowIndex] = useState<number | null>(null);
  const [showFocusRing, setShowFocusRing] = useState(false);
  const [hScrollbarH, setHScrollbarH] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rowRefsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const pendingFocusIndexRef = useRef<number | null>(null);
  const pointerDownRowRef = useRef(false);

  const { dimCount, d0Col, suppression, columnSpecs, formatRow, heatmap, darkSurface, rowBorderColor, columns, sorting } =
    useTableModel(widget, result, comparisonStatus, dimensionFields, metricFields, metricLabels, theme, calendar, sort);

  const table = useTable({
    features: TABLE_FEATURES,
    data: result.rows,
    columns,
    state: { sorting },
    manualSorting: true,
    enableMultiSort: true,
  });

  const rows = table.getRowModel().rows;
  const totalsRow =
    widget.style.showTotals && totals && totals.rows.length > 0 ? totals.rows[0]! : null;
  const showTotalsRow = Boolean(totalsRow && rows.length > 0);
  const totalsRowReserve = showTotalsRow ? TOTALS_ROW_OUTER_HEIGHT : 0;

  const safeW = Math.max(0, width);
  const noteReserve = suppression ? NOTE_HEIGHT : 0;
  const safeH = Math.max(0, height - noteReserve);

  const { gridTemplateColumns, needsHorizontalScroll, totalScrollWidth } = useColumnLayout(
    columnSpecs,
    result.rows,
    showTotalsRow ? totalsRow : null,
    totals?.columns,
    widget.style,
    theme,
    width,
    safeH,
  );

  // Measure actual horizontal scrollbar height (0px for overlay scrollbars, ~15px for classic scrollbars)
  // so visible body rows and their bottom metric bars are never clipped by a horizontal scrollbar.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const measured = needsHorizontalScroll && el ? Math.max(0, el.offsetHeight - el.clientHeight) : 0;
    setHScrollbarH((prev) => (prev === measured ? prev : measured));
  }, [needsHorizontalScroll, width, safeH, totalScrollWidth]);

  const effectiveBodyH = Math.max(0, safeH - HEADER_TOTAL_HEIGHT - totalsRowReserve - hScrollbarH);
  const hasImages = columnSpecs.some((spec) => cellKind(spec) === "image");
  const { rowHeight, visibleRows } = computeTableRowHeight(effectiveBodyH, hasImages);

  const { virtualItems, totalHeight, scrollOffset, scrollToOffset } = useRowVirtualizer(rows.length, rowHeight, scrollRef);

  // Snap viewport height to an exact multiple of `rowHeight` when more rows exist than fit,
  // so the final visible row's bottom inline metric bar is never sliced off at the bottom edge.
  const scrollViewportHeight =
    rows.length > visibleRows && visibleRows > 0
      ? Math.min(safeH, HEADER_TOTAL_HEIGHT + visibleRows * rowHeight + totalsRowReserve + hScrollbarH)
      : safeH;

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const scrolled = el.scrollLeft > 0;
    setIsScrolledX((prev) => (prev === scrolled ? prev : scrolled));
  };

  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(onElementClick && dimCount > 0);
  const contextMenuEnabled = Boolean(onElementContextMenu && dimCount > 0);

  useEffect(() => {
    if (!clickable) {
      pendingFocusIndexRef.current = null;
      // oxlint-disable-next-line react/set-state-in-effect -- resets keyboard focus state when rows stop being clickable
      setFocusedRowIndex(null);
      setShowFocusRing(false);
    }
  }, [clickable]);

  useEffect(() => {
    if (rows.length === 0) {
      pendingFocusIndexRef.current = null;
      // oxlint-disable-next-line react/set-state-in-effect -- resets keyboard focus state when the rows change
      setActiveRowIndex(0);
      setFocusedRowIndex(null);
      return;
    }
    setActiveRowIndex((prev) => clampRowIndex(prev, rows.length));
  }, [rows.length]);

  useEffect(() => {
    if (!clickable) return;
    const target = pendingFocusIndexRef.current;
    if (target === null) return;
    const el = rowRefsRef.current.get(target);
    if (el) {
      pendingFocusIndexRef.current = null;
      el.focus({ preventScroll: true });
    }
  });

  const handleRowKeyDown = (e: KeyboardEvent<HTMLDivElement>, rowIndex: number, rawD0: ScalarValue) => {
    if (!clickable || rows.length === 0) return;

    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onElementClick?.(rawD0, e.shiftKey || e.ctrlKey || e.metaKey);
      return;
    }

    const scrollEl = scrollRef.current;
    const viewportH = scrollEl?.clientHeight ?? scrollViewportHeight;
    const pageSize = Math.max(
      1,
      Math.floor(Math.max(rowHeight, viewportH - HEADER_TOTAL_HEIGHT - totalsRowReserve) / rowHeight),
    );
    const nextIdx = nextRowIndexForKey(rowIndex, e.key, rows.length, pageSize);
    if (nextIdx === null) return;

    e.preventDefault();
    setShowFocusRing(true);
    setActiveRowIndex(nextIdx);
    setFocusedRowIndex(nextIdx);

    const currentScrollTop = scrollEl?.scrollTop ?? 0;
    const targetScrollTop = computeRowScrollTop({
      rowIndex: nextIdx,
      rowHeight,
      headerHeight: HEADER_TOTAL_HEIGHT,
      totalsRowHeight: totalsRowReserve,
      viewportHeight: viewportH,
      currentScrollTop,
    });
    if (targetScrollTop !== currentScrollTop) {
      scrollToOffset(targetScrollTop);
    }

    const nextEl = rowRefsRef.current.get(nextIdx);
    if (nextEl) {
      pendingFocusIndexRef.current = null;
      nextEl.focus({ preventScroll: true });
    } else {
      pendingFocusIndexRef.current = nextIdx;
    }
  };

  const renderedIndices = virtualItems.map((v) => v.index);
  const firstVisibleItem =
    virtualItems.find((v) => v.start >= scrollOffset) ?? virtualItems[0];
  const tabStopIndex = clickable
    ? resolveRovingTabStopIndex(
        activeRowIndex,
        renderedIndices,
        rows.length,
        firstVisibleItem?.index,
      )
    : -1;

  const headerBg = darkSurface
    ? withAlpha(theme.border, 0.35)
    : withAlpha(theme.background, 0.9);
  const hoverBg = withAlpha(theme.accent, darkSurface ? 0.14 : 0.06);
  const focusBg = withAlpha(theme.accent, darkSurface ? 0.16 : 0.08);
  const selectedBg = withAlpha(theme.accent, darkSurface ? 0.28 : 0.15);
  const stickyShadow = darkSurface
    ? "4px 0 8px -2px rgba(0, 0, 0, 0.45)"
    : "4px 0 8px -2px rgba(15, 23, 42, 0.12)";

  const note = suppression ? (
    <div
      style={{
        height: NOTE_HEIGHT,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        padding: `0 ${CELL_PAD_X}px`,
        borderBottom: `1px solid ${rowBorderColor}`,
        overflow: "hidden",
        fontFamily: theme.fontFamily,
      }}
    >
      <SuppressionNote suppression={suppression} color={theme.mutedText} fontSize={11} testId="table-comparison-note" />
    </div>
  ) : null;

  const grid = (
    <div
      ref={scrollRef}
      onScroll={needsHorizontalScroll ? handleScroll : undefined}
      onPointerDown={() => {
        pendingFocusIndexRef.current = null;
      }}
      style={{
        width: safeW,
        height: scrollViewportHeight,
        overflowX: needsHorizontalScroll ? "auto" : "hidden",
        overflowY: "auto",
        position: "relative",
        fontFamily: theme.fontFamily,
        fontSize: 12,
        color: theme.text,
      }}
    >
      <div
        role="table"
        aria-rowcount={rows.length + 1 + (showTotalsRow ? 1 : 0)}
        style={{
          width: "100%",
          minWidth: needsHorizontalScroll ? totalScrollWidth : undefined,
          position: "relative",
        }}
      >
        <div
          role="rowgroup"
          style={{
            position: "sticky",
            top: 0,
            zIndex: 4,
            backgroundColor: theme.surface,
            borderBottom: `1px solid ${theme.border}`,
          }}
        >
          {table.getHeaderGroups().map((headerGroup) => (
            <div
              key={headerGroup.id}
              role="row"
              aria-rowindex={1}
              style={{
                display: "grid",
                gridTemplateColumns,
                height: HEADER_HEIGHT,
                backgroundColor: headerBg,
              }}
            >
              {headerGroup.headers.map((header, colIdx) => {
                const spec = header.column.columnDef.meta;
                const sorted = header.column.getIsSorted();
                const sortIndex = header.column.getSortIndex();
                const priority = sorting.length > 1 && sortIndex >= 0 ? sortIndex + 1 : null;
                const isStickyFirst = needsHorizontalScroll && colIdx === 0;
                return (
                  <div
                    key={header.id}
                    role="columnheader"
                    className="qc-nodrag"
                    aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}
                    title={
                      (onHeaderSort
                        ? `Sort by ${spec?.ariaLabel ?? spec?.label ?? header.id} (Shift+click for secondary sort)`
                        : (spec?.ariaLabel ?? spec?.label ?? header.id)) + (spec?.field?.description ? `\n${spec.field.description}` : "")
                    }
                    style={{
                      display: "flex",
                      borderRight: isStickyFirst ? `1px solid ${rowBorderColor}` : undefined,
                      backgroundColor: isStickyFirst ? theme.surface : "transparent",
                      backgroundImage: isStickyFirst
                        ? `linear-gradient(${headerBg}, ${headerBg})`
                        : undefined,
                      boxShadow: isStickyFirst && isScrolledX ? stickyShadow : undefined,
                      position: isStickyFirst ? "sticky" : undefined,
                      left: isStickyFirst ? 0 : undefined,
                      zIndex: isStickyFirst ? 5 : undefined,
                      overflow: "hidden",
                    }}
                  >
                    <button
                      type="button"
                      aria-label={spec?.ariaLabel}
                      onClick={onHeaderSort ? (e) => onHeaderSort(header.column.id, e.shiftKey) : undefined}
                      style={{
                        display: "flex",
                        flex: 1,
                        minWidth: 0,
                        alignItems: "center",
                        justifyContent: spec?.isNumeric ? "flex-end" : "flex-start",
                        gap: 5,
                        padding: `0 ${CELL_PAD_X}px`,
                        border: "none",
                        background: "transparent",
                        outlineOffset: -2,
                        color: sorted ? theme.text : theme.mutedText,
                        fontWeight: 600,
                        fontSize: 11,
                        letterSpacing: "0.02em",
                        cursor: onHeaderSort ? "pointer" : "default",
                        textAlign: spec?.isNumeric ? "right" : "left",
                        userSelect: "none",
                      }}
                    >
                      <span
                        style={{
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        <table.FlexRender header={header} />
                      </span>
                      <SortIndicator
                        direction={sorted}
                        priority={priority}
                        color={theme.accent}
                        mutedColor={theme.mutedText}
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {rows.length === 0 ? (
          <div
            style={{
              height: Math.max(64, height - HEADER_HEIGHT),
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: theme.mutedText,
              fontSize: 12,
            }}
          >
            No rows
          </div>
        ) : (
          <div
            role="rowgroup"
            style={{
              height: totalHeight,
              position: "relative",
              width: "100%",
            }}
          >
            {virtualItems.map((virtualRow) => {
              const row = rows[virtualRow.index]!;
              const formatCell = formatRow?.(row.original);
              const rawD0 = dimCount > 0 ? (row.original[d0Col] as ScalarValue) : null;
              const selected = dimCount > 0 && isValueSelected(rawD0, selectedValues);
              const hovered = hoveredRowId === row.id;
              const isFocusVisible =
                clickable && showFocusRing && focusedRowIndex === virtualRow.index;
              const rowTint = selected
                ? selectedBg
                : isFocusVisible
                  ? focusBg
                  : hovered
                    ? hoverBg
                    : undefined;

              return (
                <div
                  key={row.id}
                  ref={
                    clickable
                      ? (el) => {
                          if (!el) return;
                          rowRefsRef.current.set(virtualRow.index, el);
                          return () => {
                            rowRefsRef.current.delete(virtualRow.index);
                          };
                        }
                      : undefined
                  }
                  role="row"
                  aria-rowindex={virtualRow.index + 2}
                  aria-selected={selected || undefined}
                  data-row-index={virtualRow.index}
                  tabIndex={clickable ? (virtualRow.index === tabStopIndex ? 0 : -1) : undefined}
                  onMouseEnter={() => setHoveredRowId(row.id)}
                  onMouseLeave={() => setHoveredRowId((prev) => (prev === row.id ? null : prev))}
                  onPointerDown={
                    clickable
                      ? () => {
                          pointerDownRowRef.current = true;
                        }
                      : undefined
                  }
                  onFocus={
                    clickable
                      ? () => {
                          const fromPointer = pointerDownRowRef.current;
                          pointerDownRowRef.current = false;
                          setActiveRowIndex(virtualRow.index);
                          setFocusedRowIndex(virtualRow.index);
                          setShowFocusRing(!fromPointer);
                        }
                      : undefined
                  }
                  onBlur={
                    clickable
                      ? () => {
                          setFocusedRowIndex((prev) => (prev === virtualRow.index ? null : prev));
                        }
                      : undefined
                  }
                  onKeyDown={
                    clickable ? (e) => handleRowKeyDown(e, virtualRow.index, rawD0) : undefined
                  }
                  onClick={
                    clickable
                      ? (e) => {
                          setActiveRowIndex(virtualRow.index);
                          onElementClick?.(rawD0, e.ctrlKey || e.metaKey || e.shiftKey);
                        }
                      : undefined
                  }
                  onContextMenu={
                    contextMenuEnabled
                      ? (e) => {
                          e.preventDefault();
                          onElementContextMenu?.(rawD0, e.clientX, e.clientY);
                        }
                      : undefined
                  }
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: rowHeight,
                    transform: `translateY(${virtualRow.start}px)`,
                    display: "grid",
                    gridTemplateColumns,
                    borderBottom: `1px solid ${rowBorderColor}`,
                    boxSizing: "border-box",
                    cursor: clickable ? "pointer" : "default",
                    backgroundColor: rowTint ?? "transparent",
                    boxShadow: selected ? `inset 3px 0 0 ${theme.accent}` : undefined,
                    outline: isFocusVisible ? `2px solid ${theme.accent}` : "none",
                    outlineOffset: isFocusVisible ? -2 : undefined,
                    zIndex: isFocusVisible ? 3 : undefined,
                    fontWeight: selected ? 600 : undefined,
                    opacity: hasSelection && !selected ? 0.4 : 1,
                    transition: "background-color 100ms ease, opacity 120ms ease",
                  }}
                >
                  {row.getAllCells().map((cell, colIdx) => {
                    const rulePaint = formatCell?.(cell.column.id);
                    // A rule that sets a background wins; the heatmap fills in otherwise (and a rule's text colour still
                    // applies where it reads on the heatmap colour).
                    const heatPaint = rulePaint?.background === undefined
                      ? heatmap?.paint(cell.column.id, row.original)
                      : undefined;
                    const paint = heatPaint ? paintOverHeat(heatPaint, rulePaint) : rulePaint;
                    const paintVariables = {
                      "--qc-rule-text": paint?.color,
                      "--qc-rule-text-opacity": paint?.color === undefined ? undefined : 1,
                    };
                    const background = paint?.background === "transparent" ? undefined : paint?.background;
                    const isStickyFirst = needsHorizontalScroll && colIdx === 0;
                    const stickyCellShadows: string[] = [];
                    if (colIdx === 0 && selected && (isStickyFirst || background !== undefined)) {
                      stickyCellShadows.push(`inset 3px 0 0 ${theme.accent}`);
                    }
                    if (isStickyFirst && isFocusVisible) {
                      stickyCellShadows.push(
                        `inset 0 2px 0 ${theme.accent}`,
                        `inset 0 -2px 0 ${theme.accent}`,
                        `inset 2px 0 0 ${theme.accent}`,
                      );
                    }
                    if (isStickyFirst && isScrolledX) {
                      stickyCellShadows.push(stickyShadow);
                    }
                    return (
                      <div
                        key={cell.id}
                        role="cell"
                        style={{
                          height: "100%",
                          overflow: "hidden",
                          position: isStickyFirst ? "sticky" : undefined,
                          left: isStickyFirst ? 0 : undefined,
                          zIndex: isStickyFirst ? 2 : undefined,
                          ...paintVariables,
                          color: paint?.color,
                          backgroundColor: background ?? (isStickyFirst ? theme.surface : undefined),
                          backgroundImage:
                            rowTint && (isStickyFirst || background !== undefined)
                              ? `linear-gradient(${rowTint}, ${rowTint})`
                              : undefined,
                          borderRight: isStickyFirst ? `1px solid ${rowBorderColor}` : undefined,
                          boxShadow:
                            stickyCellShadows.length > 0
                              ? stickyCellShadows.join(", ")
                              : undefined,
                        }}
                      >
                        <table.FlexRender cell={cell} />
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}

        {showTotalsRow && totalsRow && (
          <div
            role="rowgroup"
            data-totals-rowgroup="true"
            style={{
              position: "sticky",
              bottom: 0,
              zIndex: 4,
              backgroundColor: theme.surface,
              borderTop: `1px solid ${theme.border}`,
            }}
          >
            <div
              role="row"
              data-totals-row="true"
              aria-rowindex={rows.length + 2}
              style={{
                display: "grid",
                gridTemplateColumns,
                height: TOTALS_ROW_HEIGHT,
                backgroundColor: headerBg,
                fontWeight: 600,
                color: theme.text,
              }}
            >
              {columnSpecs.map((spec, colIdx) => {
                const isStickyFirst = needsHorizontalScroll && colIdx === 0;
                const isMetric = spec.kind === "metric";
                const isComp = isComparisonKind(spec.kind);
                let text = "";
                let tooltip: string | undefined;
                let color = theme.text;
                let isNull = false;
                let tone: DeltaTone | undefined;

                if (isMetric) {
                  const raw = totalsRow[resolveColumnIndex(totals?.columns ?? [], spec.id, spec.metricIndex)];
                  isNull = raw === null || raw === undefined;
                  text = formatMetricValue(raw, spec.field, spec.format ?? widget.style);
                  tooltip = text || undefined;
                  color = isNull ? theme.mutedText : theme.text;
                } else if (isComparisonKind(spec.kind)) {
                  const curIdx = resolveColumnIndex(totals?.columns ?? [], `m${spec.metricIndex}`, -1);
                  const prevIdx = resolveColumnIndex(totals?.columns ?? [], `m${spec.metricIndex}_prev`, -1);
                  if (curIdx >= 0 && prevIdx >= 0) {
                    const comp = formatComparisonCell(
                      spec.kind,
                      totalsRow[curIdx],
                      totalsRow[prevIdx],
                      spec.field,
                      spec.format ?? widget.style,
                    );
                    text = comp.text;
                    tooltip = comp.tooltip;
                    const isDelta = spec.kind !== "comparison-prev";
                    tone = isDelta ? comp.tone : undefined;
                    color = isDelta ? toneColor(comp.tone, theme) : theme.mutedText;
                  }
                } else if (colIdx === 0) {
                  text = "Total";
                  tooltip = text;
                }

                return (
                  <div
                    key={spec.id}
                    role="cell"
                    data-col-id={spec.id}
                    data-tone={tone}
                    title={tooltip}
                    style={{
                      height: "100%",
                      overflow: "hidden",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: isMetric || isComp ? "flex-end" : "flex-start",
                      padding: `0 ${CELL_PAD_X}px`,
                      boxSizing: "border-box",
                      position: isStickyFirst ? "sticky" : undefined,
                      left: isStickyFirst ? 0 : undefined,
                      zIndex: isStickyFirst ? 5 : undefined,
                      backgroundColor: isStickyFirst ? theme.surface : undefined,
                      backgroundImage: isStickyFirst
                        ? `linear-gradient(${headerBg}, ${headerBg})`
                        : undefined,
                      borderRight: isStickyFirst ? `1px solid ${rowBorderColor}` : undefined,
                      boxShadow: isStickyFirst && isScrolledX ? stickyShadow : undefined,
                    }}
                  >
                    <span
                      style={{
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        fontVariantNumeric: isMetric || isComp ? "tabular-nums" : undefined,
                        color,
                        fontStyle: isNull ? "italic" : undefined,
                        opacity: isNull ? 0.75 : 1,
                      }}
                    >
                      {text}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (!pagerView && !note) return grid;
  return (
    <div style={{ width: safeW, height: Math.max(0, outerHeight), display: "flex", flexDirection: "column" }}>
      {note}
      {grid}
      {pagerView && (
        <div
          data-table-pager="true"
          className="qc-nodrag"
          style={{
            marginTop: "auto",
            height: PAGER_HEIGHT,
            flex: "none",
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 8,
            padding: `0 ${CELL_PAD_X}px`,
            boxSizing: "border-box",
            borderTop: `1px solid ${theme.border}`,
            fontFamily: theme.fontFamily,
            fontSize: 12,
            color: theme.mutedText,
          }}
        >
          <span data-pager-label="true" style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
            {pagerView.label}
          </span>
          <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
            Page {pagerView.page + 1} of {pagerView.pageCount}
          </span>
          {(["Previous page", "Next page"] as const).map((name, i) => {
            const enabled = i === 0 ? pagerView.canPrev : pagerView.canNext;
            return (
              <button
                key={name}
                type="button"
                aria-label={name}
                disabled={!enabled || !onPageChange}
                onClick={() => onPageChange?.(pagerView.page + (i === 0 ? -1 : 1))}
                style={{
                  width: 24,
                  height: 24,
                  flexShrink: 0,
                  borderRadius: 4,
                  border: `1px solid ${theme.border}`,
                  background: "transparent",
                  color: theme.text,
                  opacity: enabled ? 1 : 0.4,
                  cursor: enabled ? "pointer" : "default",
                }}
              >
                {i === 0 ? "‹" : "›"}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
