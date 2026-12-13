import { useId, useState, type CSSProperties, type MouseEvent, type ReactNode, type UIEvent } from "react";
import type { CellPaint } from "./conditionalFormatting";
import { compilePivotFormatting } from "./pivotFormatting";
import type { Field, NumberFormatSettings, ScalarValue } from "../../document/types";
import { dimensionLabel, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { gridLineColor, isDarkColor, withAlpha } from "./color";
import { EmptyState } from "./EmptyState";
import { measureTextWidth } from "./measure";
import { isValueSelected, labelMetrics } from "./options";
import { pivotTable, type PivotTable, type PivotValues } from "./pivot";
import { pivotColumnCount } from "../../query/pivotQuery";

const ROW_H = 30;
const NOTE_H = 24;
const PAD_X = 10;
const MIN_COL_W = 56;
const MAX_COL_W = 220;
const MAX_ROW_HEADER_W = 200;
const VSCROLL_RESERVE = 16;

type Span = { start: number; size: number };

/** Runs of consecutive tuples that share their first `depth + 1` values (the merged header cells at that level). */
function spans(tuples: ScalarValue[][], depth: number): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < tuples.length; i++) {
    const prev = out[out.length - 1];
    const same = prev !== undefined && tuples[i]!.slice(0, depth + 1).every((v, k) => v === tuples[prev.start]![k]);
    if (same) prev.size++;
    else out.push({ start: i, size: 1 });
  }
  return out;
}

const clampW = (w: number, max = MAX_COL_W) => Math.ceil(Math.max(MIN_COL_W, Math.min(max, w)));
// Sticky cells need an opaque surface under their tint.
const tint = (bg: string, surface: string) => ({ backgroundColor: surface, backgroundImage: `linear-gradient(${bg}, ${bg})` });
const paintStyle = (paint: CellPaint | undefined, surface: string, sticky = false): CSSProperties => {
  if (!paint) return {};
  const out: CSSProperties = {};
  if (paint.background && paint.background !== "transparent") {
    if (sticky) Object.assign(out, { backgroundColor: surface, backgroundImage: `linear-gradient(${paint.background}, ${paint.background})` });
    else out.backgroundColor = paint.background;
  }
  if (paint.color) out.color = paint.color;
  return out;
};

type PivotLayoutInput = {
  table: PivotTable;
  fontFamily: string;
  /** Row and column dimension counts. */
  r: number;
  c: number;
  metricLabels: string[];
  metricFields: (Field | null)[];
  formats: NumberFormatSettings[];
  showMetricRow: boolean;
  showRowTotals: boolean;
  showColumnTotals: boolean;
  showGrand: boolean;
  /** Width to stretch the columns to when they need less. */
  available: number;
  dimName: (i: number) => string;
  dimLabel: (value: ScalarValue, dimIndex: number) => string;
};

/** Column widths that fit each header and value, stretched to fill the available width. */
function pivotLayout({ table, fontFamily, r, c, metricLabels, metricFields, formats, showMetricRow, showRowTotals, showColumnTotals, showGrand, available, dimName, dimLabel }: PivotLayoutInput) {
  const rowHeaderCols = Math.max(1, r);
  const metricCount = formats.length;
  const headerFont = `600 11px ${fontFamily}`;
  const cellFont = `400 12px ${fontFamily}`;
  const boldFont = `600 12px ${fontFamily}`;
  // Headers are bold with letter spacing, which canvas measuring leaves out.
  const text = (s: string, font: string) => measureTextWidth(s, font, 12, { tabularNums: true }) * (font === headerFont ? 1.08 : 1) + PAD_X * 2 + 4;
  const rowHeaderWidths = Array.from({ length: rowHeaderCols }, (_, k) => {
    if (r === 0) return MIN_COL_W;
    let w = text(dimName(k), headerFont);
    for (const tuple of table.rowHeaders) w = Math.max(w, text(dimLabel(tuple[k] ?? null, k), cellFont));
    if (k === 0 && showColumnTotals) w = Math.max(w, text("Total", boldFont));
    return clampW(w, MAX_ROW_HEADER_W);
  });
  // The corner above the row headers names the column dimensions, so it must fit them too.
  const cornerNeed = Math.min(MAX_ROW_HEADER_W * rowHeaderCols, Math.max(0, ...Array.from({ length: showMetricRow ? c : c - 1 }, (_, l) => text(dimName(r + l), headerFont))));
  const cornerHave = rowHeaderWidths.reduce((a, b) => a + b, 0);
  if (cornerNeed > cornerHave) rowHeaderWidths[rowHeaderCols - 1] = rowHeaderWidths[rowHeaderCols - 1]! + Math.ceil(cornerNeed - cornerHave);
  const metricWidth = (values: (PivotValues | null | undefined)[], m: number, bold: (PivotValues | null | undefined)[] = []) => {
    let w = showMetricRow ? text(metricLabels[m] ?? "", headerFont) : 0;
    for (const v of values) if (v) w = Math.max(w, text(formatMetricValue(v[m], metricFields[m] ?? null, formats[m]!), cellFont));
    for (const v of bold) if (v) w = Math.max(w, text(formatMetricValue(v[m], metricFields[m] ?? null, formats[m]!), boldFont));
    return w;
  };
  const dataWidths: number[] = [];
  table.columnHeaders.forEach((tuple, j) => {
    const values = table.cells.map((row) => row[j]);
    const totals = showColumnTotals ? [table.columnTotals?.[j]] : [];
    const widths = Array.from({ length: metricCount }, (_, m) => metricWidth(values, m, totals));
    // The innermost column header spans this column's metrics, so they share its width.
    const label = c > 0 ? text(dimLabel(tuple[c - 1] ?? null, r + c - 1), headerFont) : 0;
    const sum = widths.reduce((a, b) => a + b, 0);
    dataWidths.push(...widths.map((w) => w + Math.max(0, label - sum) / Math.max(1, metricCount)));
  });
  const totalWidths = showRowTotals
    ? Array.from({ length: metricCount }, (_, m) =>
        Math.max(metricWidth([], m, [...(table.rowTotals ?? []), showGrand ? table.grandTotal : null]), text("Total", headerFont) / metricCount),
      )
    : [];
  let data = [...dataWidths, ...totalWidths].map((w) => clampW(w));
  const fixed = rowHeaderWidths.reduce((a, b) => a + b, 0);
  const natural = fixed + data.reduce((a, b) => a + b, 0);
  if (natural < available && data.length > 0) {
    const extra = (available - natural) / data.length;
    data = data.map((w) => Math.floor(w + extra));
  }
  const lefts = rowHeaderWidths.map((_, k) => rowHeaderWidths.slice(0, k).reduce((a, b) => a + b, 0));
  return { rowHeaderWidths, data, lefts, total: fixed + data.reduce((a, b) => a + b, 0) };
}

type P = ChartRendererProps;

// Its own hook so React Compiler caches it on the data and style alone: a selection change or scroll then restyles rows
// without re-pivoting, re-formatting or re-measuring.
function usePivotModel(
  query: P["widget"]["query"],
  style: P["widget"]["style"],
  result: P["result"],
  dimensionFields: P["dimensionFields"],
  metricFields: P["metricFields"],
  propMetricLabels: P["metricLabels"],
  theme: P["theme"],
  calendar: P["calendar"],
) {
  "use memo";
  const table = pivotTable(result, query);
  const c = pivotColumnCount(query);
  const r = query.dimensions.length - c;
  const metricCount = query.metrics.length;
  const metricLabels = labelMetrics(query.metrics, metricFields, propMetricLabels);
  const formats: NumberFormatSettings[] = query.metrics.map((m, i) => resolveMetricFormat(m, metricFields[i] ?? null, style));
  const fiscal = calendar?.fiscalYearStartMonth;
  const dimLabel = (value: ScalarValue, dimIndex: number) =>
    formatDimensionValue(value, dimensionFields[dimIndex] ?? null, query.dimensions[dimIndex]?.granularity, fiscal);
  const dimName = (i: number) => dimensionLabel(query.dimensions[i], dimensionFields[i] ?? null);

  const showRowTotals = style.pivotRowTotals !== false && c > 0 && table.rowTotals !== null;
  const showColumnTotals = style.pivotColumnTotals !== false && r > 0 && table.columnTotals !== null;
  const showGrand = showRowTotals && showColumnTotals && table.grandTotal !== null;
  const showMetricRow = c === 0 || metricCount > 1;
  const noteParts: string[] = [];
  if (table.truncatedRows) noteParts.push(`Showing the first ${table.rowHeaders.length} rows`);
  if (table.truncatedColumns) noteParts.push(`top ${table.columnHeaders.length} columns`);
  const note = noteParts.length > 0 ? (noteParts.length === 1 && table.truncatedColumns ? `Showing the ${noteParts[0]}` : noteParts.join(" · ")) : null;

  const value = (v: PivotValues | null | undefined, m: number) => formatMetricValue(v?.[m] ?? null, metricFields[m] ?? null, formats[m]!);

  const formatting = compilePivotFormatting(style.conditionalFormatting, style.heatmaps, query, table, theme);

  // Value cells depend on the data and formats only, so a selection change (which restyles every row) reuses them.
  const valueCells = table.cells.map((rowCells, i) => {
    const cells: ReactNode[] = [];
    rowCells.forEach((cell, j) => {
      for (let m = 0; m < metricCount; m++) {
        const text = value(cell, m);
        cells.push(
          <td
            key={`${j}:${m}`}
            className={m === 0 && j > 0 && c > 0 ? "qc-pv-num qc-pv-group" : "qc-pv-num"}
            title={text || undefined}
            style={paintStyle(formatting?.cell(i, j, m), theme.surface)}
          >
            {text}
          </td>,
        );
      }
    });
    if (showRowTotals) {
      for (let m = 0; m < metricCount; m++) {
        const text = value(table.rowTotals![i], m);
        cells.push(
          <td key={`t:${m}`} className={m === 0 ? "qc-pv-num qc-pv-total qc-pv-group" : "qc-pv-num qc-pv-total"} title={text || undefined}>
            {text}
          </td>,
        );
      }
    }
    return cells;
  });

  const levelSpans = Array.from({ length: r }, (_, k) => new Map(spans(table.rowHeaders, k).map((s) => [s.start, s])));
  return { table, c, r, metricCount, metricLabels, formats, dimLabel, dimName, showRowTotals, showColumnTotals, showGrand, showMetricRow, note, value, formatting, valueCells, levelSpans };
}

type PivotModel = ReturnType<typeof usePivotModel>;

function usePivotLayout(model: PivotModel, metricFields: P["metricFields"], fontFamily: string, available: number) {
  "use memo";
  const { table, r, c, metricLabels, formats, showMetricRow, showRowTotals, showColumnTotals, showGrand, dimName, dimLabel } = model;
  return pivotLayout({
    table,
    fontFamily,
    r,
    c,
    metricLabels,
    metricFields,
    formats,
    showMetricRow,
    showRowTotals,
    showColumnTotals,
    showGrand,
    available,
    dimName,
    dimLabel,
  });
}

export function PivotRenderer(props: ChartRendererProps) {
  const { widget, result, dimensionFields, metricFields, metricLabels: propMetricLabels, theme, calendar, selectedValues, onElementClick, onElementContextMenu, width, height } = props;
  const scopeId = `qc-pivot-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [scrolled, setScrolled] = useState(false);

  const model = usePivotModel(widget.query, widget.style, result, dimensionFields, metricFields, propMetricLabels, theme, calendar);
  const { table, c, r, metricCount, metricLabels, dimLabel, dimName, showRowTotals, showColumnTotals, showGrand, showMetricRow, note, value, formatting, valueCells, levelSpans } =
    model;
  const rowHeaderCols = Math.max(1, r);

  const headerRowCount = c + (showMetricRow ? 1 : 0);
  const bodyHeight = Math.max(0, height - (note ? NOTE_H : 0));
  const tableHeight = (headerRowCount + table.rowHeaders.length + (showColumnTotals ? 1 : 0)) * ROW_H;
  // Room for a classic vertical scrollbar when the rows overflow, so stretching never forces a horizontal one.
  const available = Math.max(0, width - (tableHeight > bodyHeight ? VSCROLL_RESERVE : 0));

  const layout = usePivotLayout(model, metricFields, theme.fontFamily, available);

  const dark = isDarkColor(theme.surface);
  const line = gridLineColor(theme);
  const headerBg = dark ? withAlpha(theme.border, 0.35) : withAlpha(theme.background, 0.9);
  const hoverBg = withAlpha(theme.accent, dark ? 0.14 : 0.06);
  const selectedBg = withAlpha(theme.accent, dark ? 0.28 : 0.15);
  const stickyShadow = dark ? "4px 0 8px -2px rgba(0, 0, 0, 0.45)" : "4px 0 8px -2px rgba(15, 23, 42, 0.12)";
  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(onElementClick) && r > 0;

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollLeft > 0;
    setScrolled((prev) => (prev === next ? prev : next));
  };

  const body = table.rowHeaders.map((tuple, i) => {
    const first = r > 0 ? (tuple[0] ?? null) : null;
    const selected = r > 0 && isValueSelected(first, selectedValues);
    const dimmed = hasSelection && !selected;
    const click = (e: MouseEvent) => onElementClick?.(first, e.ctrlKey || e.metaKey || e.shiftKey);
    const contextMenu = onElementContextMenu && r > 0
      ? (e: MouseEvent) => {
        e.preventDefault();
        onElementContextMenu(first, e.clientX, e.clientY);
      }
      : undefined;
    const headers: ReactNode[] = [];
    if (r === 0) {
      headers.push(
        <th key="h" scope="row" className="qc-pv-rh" style={{ left: 0, fontWeight: 500, ...paintStyle(formatting?.rowHeader(i, 0), theme.surface, true) }}>
          All
        </th>,
      );
    }
    for (let k = 0; k < r; k++) {
      const span = levelSpans[k]!.get(i);
      if (!span) continue;
      const headerPaint = formatting?.rowHeader(i, k, span.size);
      // A muted blank label, unless a rule sets the text colour (muted grey on a rule's background can be unreadable).
      const nullColor = tuple[k] === null && !headerPaint?.color ? theme.mutedText : undefined;
      const label = dimLabel(tuple[k] ?? null, k);
      const isNull = tuple[k] === null;
      const boxShadow = [selected && k === 0 ? `inset 3px 0 0 ${theme.accent}` : "", k === r - 1 && scrolled ? stickyShadow : ""].filter(Boolean).join(", ");
      headers.push(
        <th
          key={k}
          scope={span.size > 1 ? "rowgroup" : "row"}
          rowSpan={span.size > 1 ? span.size : undefined}
          className="qc-pv-rh"
          style={{
            left: layout.lefts[k],
            verticalAlign: span.size > 1 ? "top" : "middle",
            borderRight: k === r - 1 ? `1px solid ${line}` : undefined,
            boxShadow: boxShadow || undefined,
            ...(selected ? tint(selectedBg, theme.surface) : {}),
            // A formatting rule's colours show over the selection tint; the selection keeps its accent edge.
            ...paintStyle(headerPaint, theme.surface, true),
          }}
        >
          {clickable ? (
            <button
              type="button"
              className="qc-pv-btn qc-nodrag"
              // One tab stop per first-dimension group; inner levels repeat the same filter for the pointer.
              tabIndex={k === 0 ? 0 : -1}
              // Every level filters by the row's first value, so the tooltip names that value.
              title={`Filter by ${dimLabel(first, 0)}`}
              aria-pressed={selected}
              onClick={click}
              onContextMenu={contextMenu}
              style={{ color: nullColor ?? "inherit", fontStyle: isNull ? "italic" : undefined }}
            >
              {label}
            </button>
          ) : (
            <span className="qc-pv-txt" title={label} style={{ color: nullColor, fontStyle: isNull ? "italic" : undefined }}>
              {label}
            </span>
          )}
        </th>,
      );
    }
    return (
      <tr
        key={i}
        data-pivot-row={i}
        aria-selected={selected || undefined}
        style={{ opacity: dimmed ? 0.4 : 1, fontWeight: selected ? 600 : undefined, backgroundColor: selected ? selectedBg : undefined }}
      >
        {headers}
        {valueCells[i]}
      </tr>
    );
  });

  if (table.rowHeaders.length === 0 || table.columnHeaders.length === 0 || metricCount === 0) {
    return <EmptyState width={width} height={height} theme={theme} />;
  }

  const stickyCorner = (k: number, last: boolean) => ({
    left: layout.lefts[k] ?? 0,
    zIndex: 3,
    borderRight: last ? `1px solid ${line}` : undefined,
    boxShadow: last && scrolled ? stickyShadow : undefined,
  });
  const rowDimCorner = () =>
    Array.from({ length: rowHeaderCols }, (_, k) => (
      <th key={`rh-${k}`} scope="col" className="qc-pv-corner" style={{ ...stickyCorner(k, k === rowHeaderCols - 1), textAlign: "left" }}>
        <span className="qc-pv-txt">{r > 0 ? dimName(k) : ""}</span>
      </th>
    ));
  const head: ReactNode[] = Array.from({ length: c }, (_, level) => {
    const lastHeaderRow = level === headerRowCount - 1;
    const cornerCells: ReactNode[] = lastHeaderRow
      ? rowDimCorner()
      : [
          <th key="corner" colSpan={rowHeaderCols} className="qc-pv-corner" style={{ ...stickyCorner(0, true), textAlign: "right", fontWeight: 500 }}>
            <span className="qc-pv-txt">{dimName(r + level)}</span>
          </th>,
        ];
    const spanCells = spans(table.columnHeaders, level).map((span) => {
      const raw = table.columnHeaders[span.start]![level] ?? null;
      const label = dimLabel(raw, r + level);
      return (
        <th
          key={span.start}
          scope="colgroup"
          colSpan={span.size * metricCount}
          className={span.start > 0 ? "qc-pv-ch qc-pv-group" : "qc-pv-ch"}
          title={`${dimName(r + level)}: ${label}`}
          style={{
            textAlign: level === c - 1 && metricCount === 1 ? "right" : "left",
            color: raw === null ? theme.mutedText : undefined,
            fontStyle: raw === null ? "italic" : undefined,
            ...paintStyle(formatting?.columnHeader(span.start, span.size), theme.surface, true),
          }}
        >
          <span className="qc-pv-txt">{label}</span>
        </th>
      );
    });
    const totalCell =
      level === 0 && showRowTotals ? (
        <th key="total" scope="colgroup" colSpan={metricCount} rowSpan={c} className="qc-pv-ch qc-pv-group" style={{ textAlign: metricCount === 1 ? "right" : "left", verticalAlign: c > 1 ? "bottom" : "middle" }}>
          Total
        </th>
      ) : null;
    return (
      <tr key={`level-${level}`}>
        {cornerCells}
        {spanCells}
        {totalCell}
      </tr>
    );
  });
  if (showMetricRow) {
    const cells: ReactNode[] = rowDimCorner();
    const groups = table.columnHeaders.length + (showRowTotals ? 1 : 0);
    for (let j = 0; j < groups; j++) {
      // A column rule paints the metric names under its column too; the Total group (j past the columns) never is.
      const paint = j < table.columnHeaders.length ? formatting?.columnHeader(j) : undefined;
      for (let m = 0; m < metricCount; m++) {
        cells.push(
          <th key={`${j}:${m}`} scope="col" className={m === 0 && j > 0 ? "qc-pv-ch qc-pv-group" : "qc-pv-ch"} title={metricLabels[m]} style={{ textAlign: "right", ...paintStyle(paint, theme.surface, true) }}>
            <span className="qc-pv-txt">{metricLabels[m]}</span>
          </th>,
        );
      }
    }
    head.push(<tr key="metrics">{cells}</tr>);
  }

  const footer = showColumnTotals ? (
    <tfoot>
      <tr data-pivot-totals="true">
        <th scope="row" colSpan={rowHeaderCols} className="qc-pv-rh qc-pv-foot" style={{ left: 0, zIndex: 3, borderRight: `1px solid ${line}`, boxShadow: scrolled ? stickyShadow : undefined }}>
          <span className="qc-pv-txt">Total</span>
        </th>
        {table.columnHeaders.flatMap((_, j) =>
          Array.from({ length: metricCount }, (_, m) => {
            const text = value(table.columnTotals![j], m);
            return (
              <td key={`${j}:${m}`} className={m === 0 && j > 0 && c > 0 ? "qc-pv-num qc-pv-foot qc-pv-group" : "qc-pv-num qc-pv-foot"} title={text || undefined}>
                {text}
              </td>
            );
          }),
        )}
        {showRowTotals &&
          Array.from({ length: metricCount }, (_, m) => {
            const text = showGrand ? value(table.grandTotal, m) : "";
            return (
              <td key={`g:${m}`} className={m === 0 ? "qc-pv-num qc-pv-foot qc-pv-group" : "qc-pv-num qc-pv-foot"} title={text || undefined}>
                {text}
              </td>
            );
          })}
      </tr>
    </tfoot>
  ) : null;

  const s = `.${scopeId}`;
  const css = `
${s} table{border-collapse:separate;border-spacing:0;table-layout:fixed;font-size:12px;color:${theme.text}}
${s} th,${s} td{height:${ROW_H}px;box-sizing:border-box;padding:0 ${PAD_X}px;border-bottom:1px solid ${line};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
${s} thead{position:sticky;top:0;z-index:4}
${s} thead th{font-size:11px;font-weight:600;letter-spacing:0.02em;color:${theme.mutedText};background-color:${theme.surface};background-image:linear-gradient(${headerBg},${headerBg});border-bottom-color:${theme.border}}
${s} thead .qc-pv-ch{color:${theme.text}}
${s} .qc-pv-corner{position:sticky}
${s} .qc-pv-rh{position:sticky;z-index:1;background-color:${theme.surface};text-align:left;font-weight:400;padding:0}
${s} .qc-pv-rh>.qc-pv-txt{display:block;padding:0 ${PAD_X}px;line-height:${ROW_H - 1}px}
${s} .qc-pv-btn{all:unset;box-sizing:border-box;display:block;width:100%;min-height:${ROW_H - 1}px;line-height:${ROW_H - 1}px;padding:0 ${PAD_X}px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
${s} .qc-pv-btn:focus-visible{outline:2px solid ${theme.accent};outline-offset:-2px}
${s} .qc-pv-txt{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${s} .qc-pv-num{text-align:right;font-variant-numeric:tabular-nums}
${s} .qc-pv-group{border-left:1px solid ${line}}
${s} tbody .qc-pv-total{background-color:${withAlpha(theme.mutedText, dark ? 0.08 : 0.04)};font-weight:600}
${s} tbody tr:hover>td{background-image:linear-gradient(${hoverBg},${hoverBg})}
${s} tbody tr:hover>th{background-image:linear-gradient(${hoverBg},${hoverBg})}
${s} tfoot{position:sticky;bottom:0;z-index:4}
${s} tfoot th,${s} tfoot td{font-weight:600;background-color:${theme.surface};background-image:linear-gradient(${headerBg},${headerBg});border-top:1px solid ${theme.border};border-bottom:none}
${s} tfoot .qc-pv-rh{padding:0}
`;

  return (
    <div className={scopeId} style={{ width: Math.max(0, width), height: Math.max(0, height), display: "flex", flexDirection: "column", fontFamily: theme.fontFamily }}>
      <style>{css}</style>
      <div
        onScroll={onScroll}
        data-pivot-scroll="true"
        style={{ width: Math.max(0, width), height: bodyHeight, overflow: "auto", position: "relative" }}
      >
        <table aria-rowcount={headerRowCount + table.rowHeaders.length + (showColumnTotals ? 1 : 0)} style={{ width: layout.total }}>
          <colgroup>
            {layout.rowHeaderWidths.map((w, k) => (
              <col key={`r${k}`} style={{ width: w }} />
            ))}
            {layout.data.map((w, k) => (
              <col key={`d${k}`} style={{ width: w }} />
            ))}
          </colgroup>
          <thead>{head}</thead>
          <tbody>{body}</tbody>
          {footer}
        </table>
      </div>
      {note && (
        <div data-pivot-note="true" style={{ height: NOTE_H, flex: "none", display: "flex", alignItems: "center", padding: `0 ${PAD_X}px`, fontSize: 11, color: theme.mutedText, borderTop: `1px solid ${line}` }}>
          {note}
        </div>
      )}
    </div>
  );
}
