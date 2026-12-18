import type { Field, NumberFormatSettings, Theme } from "../../document/types";
import { describeComparison, deltaTone, type DeltaTone } from "../delta";
import { formatAxisValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { isCssColorOverride, withAlpha } from "./color";
import { measureTextWidth } from "./measure";
import { resolveColumnIndex, resolveMetricLabels } from "./options";
import { buildSparklineGeometry, canShowSparkline } from "./sparkline";
import { SuppressionNote } from "./SuppressionNote";

const REF_FONT_SIZE = 40;
const MAX_FONT_SIZE = 64;
const MIN_HARD_FONT_SIZE = 8;
const MIN_COMFORTABLE_FONT = 18;

export type ScorecardFit = {
  displayValue: string;
  fullValue: string;
  fontSize: number;
  usedCompact: boolean;
};

function fitFontSize(
  text: string,
  availW: number,
  maxFontSize: number,
  minFontSize: number,
  fontFamily: string,
): { fontSize: number; fitsAtMin: boolean } {
  if (text.length === 0 || availW <= 0) {
    return { fontSize: minFontSize, fitsAtMin: true };
  }
  const refWidth = measureTextWidth(text, `700 ${REF_FONT_SIZE}px ${fontFamily}`, REF_FONT_SIZE, {
    bold: true,
    tabularNums: true,
  });
  if (refWidth <= 0) {
    return { fontSize: maxFontSize, fitsAtMin: true };
  }
  // Safety margin accounts for subpixel glyph rounding across platforms so numbers never clip.
  const widthPerPx = (refWidth * 1.05) / REF_FONT_SIZE;
  const exactFit = Math.floor(availW / widthPerPx);
  const fitsAtMin = exactFit >= minFontSize;
  const clamped = Math.max(minFontSize, Math.min(maxFontSize, exactFit));
  return { fontSize: clamped, fitsAtMin };
}

// When the full value cannot fit at a readable size, falls back to the compact variant of the same format (not for
// percent), keeping the full string for tooltips.
export function fitScorecardDisplay(params: {
  hasRow: boolean;
  rawValue: unknown;
  field: Field | null;
  style: NumberFormatSettings;
  availW: number;
  availH: number;
  fontFamily: string;
}): ScorecardFit {
  const { hasRow, rawValue, field, style, availW, availH, fontFamily } = params;
  const fullValue = hasRow ? formatMetricValue(rawValue, field, style) : "—";
  const maxByHeight = Math.max(
    MIN_HARD_FONT_SIZE,
    Math.min(MAX_FONT_SIZE, Math.floor(availH * 0.52)),
  );

  const numberFormat = style.numberFormat ?? "auto";
  const canCompact =
    numberFormat !== "percent" &&
    hasRow &&
    typeof rawValue === "number" &&
    Number.isFinite(rawValue) &&
    Math.abs(rawValue) >= 1000;
  const comfortableMin = Math.min(maxByHeight, MIN_COMFORTABLE_FONT);

  if (canCompact) {
    const fullFit = fitFontSize(fullValue, availW, maxByHeight, comfortableMin, fontFamily);
    if (fullFit.fitsAtMin) {
      return {
        displayValue: fullValue,
        fullValue,
        fontSize: fullFit.fontSize,
        usedCompact: false,
      };
    }
    const compactValue = formatAxisValue(rawValue, field, style);
    if (compactValue.length < fullValue.length) {
      const compactFit = fitFontSize(
        compactValue,
        availW,
        maxByHeight,
        MIN_HARD_FONT_SIZE,
        fontFamily,
      );
      return {
        displayValue: compactValue,
        fullValue,
        fontSize: compactFit.fontSize,
        usedCompact: true,
      };
    }
  }

  const fit = fitFontSize(fullValue, availW, maxByHeight, MIN_HARD_FONT_SIZE, fontFamily);
  return {
    displayValue: fullValue,
    fullValue,
    fontSize: fit.fontSize,
    usedCompact: false,
  };
}

const MIN_COMPARISON_HEIGHT = 64;

const toneColor = (tone: DeltaTone, theme: Theme) =>
  tone === "positive" ? theme.positive : tone === "negative" ? theme.negative : theme.mutedText;

export function ScorecardRenderer(props: ChartRendererProps) {
  const { widget, result, comparison, comparisonStatus, sparkline, sparklineComparison, sparklineMeta, metricFields, theme, width, height } = props;
  const { style, query } = widget;

  const dimCount = query.dimensions.length;
  const m0Col = resolveColumnIndex(result.columns, "m0", dimCount);
  const m0Field = metricFields[0] ?? null;
  const format = resolveMetricFormat(query.metrics[0], m0Field, style);
  const label = resolveMetricLabels(props)[0] ?? m0Field?.name ?? "";

  const hasRow = result.rows.length > 0 && result.rows[0] !== undefined;
  const rawValue = hasRow ? result.rows[0]![m0Col] : undefined;
  const isNumericValue = hasRow && typeof rawValue === "number" && Number.isFinite(rawValue);

  const safeW = Math.max(40, width);
  const safeH = Math.max(40, height);
  const comparisonRow = widget.comparison !== undefined && safeH >= MIN_COMPARISON_HEIGHT;
  const wantsSparkline = style.showSparkline === true && canShowSparkline(safeW, safeH) && (sparkline !== undefined || sparklineComparison !== undefined);

  // Horizontal padding is owned by the widget frame (px-3.5) so number, label, and title align flush-left.
  const padY = wantsSparkline
    ? Math.max(4, Math.min(10, Math.round(safeH * 0.05)))
    : Math.max(4, Math.min(16, Math.round(safeH * 0.08)));

  const availW = safeW;
  const availH = Math.max(24, safeH - padY * 2);

  const sparklineHeight = wantsSparkline
    ? Math.max(20, Math.min(38, Math.round(availH * (comparisonRow ? 0.24 : 0.28))))
    : 0;
  const sparklineGeom = wantsSparkline
    ? buildSparklineGeometry({
        current: sparkline,
        comparison: sparklineComparison,
        meta: sparklineMeta,
        width: availW,
        height: sparklineHeight,
      })
    : null;
  const showSparkline = sparklineGeom !== null;

  const noteFontSize = Math.round(Math.max(11, Math.min(14, availH * 0.17)));
  const deltaFontSize = Math.round(Math.max(12, Math.min(18, availH * 0.2)));
  const comparisonRowHeight = comparisonRow ? Math.ceil((comparisonStatus?.state === "suppressed" ? noteFontSize : deltaFontSize) * 1.3) + 4 : 0;
  const sparklineReserve = showSparkline ? sparklineHeight + Math.max(3, Math.round(availH * 0.04)) : 0;
  const previousRaw = comparison?.rows[0]?.[m0Col];
  const change = comparisonRow && comparison
    ? describeComparison(hasRow ? rawValue : null, previousRaw, { display: style.deltaDisplay ?? "percent", field: m0Field, style: format })
    : null;
  const suppression = comparisonRow && comparisonStatus?.state === "suppressed" ? comparisonStatus : null;

  const { displayValue, fullValue, fontSize: valueFontSize } = fitScorecardDisplay({
    hasRow,
    rawValue,
    field: m0Field,
    style: format,
    availW,
    availH: Math.max(24, availH - comparisonRowHeight - sparklineReserve),
    fontFamily: theme.fontFamily,
  });

  const labelFontSize = Math.round(Math.max(11, Math.min(14, availH * 0.17)));
  const valueColor = isCssColorOverride(style.color) ? style.color!.trim() : theme.text;
  const sparklineColor = isCssColorOverride(style.color) ? style.color!.trim() : theme.accent;
  const showLabel = label.length > 0 && safeH >= 56;
  const gap = showSparkline
    ? Math.max(3, Math.min(6, Math.round(valueFontSize * 0.14)))
    : Math.max(4, Math.round(valueFontSize * 0.16));

  const sparklineTitle = sparklineMeta
    ? [
        `Trend by ${sparklineMeta.granularity} (${sparklineMeta.current.from} – ${sparklineMeta.current.to})`,
        ...(sparklineMeta.previous && sparklineGeom?.comparison
          ? [`Comparison (dashed): ${sparklineMeta.previous.from} – ${sparklineMeta.previous.to}`]
          : []),
      ].join("\n")
    : "Trend";

  return (
    <div
      style={{
        width: Math.max(0, width),
        height: Math.max(0, height),
        padding: `${padY}px 0`,
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        justifyContent: "center",
        gap,
        fontFamily: theme.fontFamily,
        overflow: "hidden",
      }}
    >
      <div
        title={fullValue}
        style={{
          fontSize: valueFontSize,
          lineHeight: 1.08,
          fontWeight: 700,
          letterSpacing: "-0.025em",
          fontVariantNumeric: "tabular-nums",
          color: hasRow ? valueColor : theme.mutedText,
          maxWidth: "100%",
          whiteSpace: "nowrap",
          overflow: isNumericValue ? "visible" : "hidden",
          textOverflow: isNumericValue ? "clip" : "ellipsis",
        }}
      >
        {displayValue}
      </div>
      {change && <span className="sr-only">{change.tooltip.replace(/\n/g, ", ")}</span>}
      {change && (
        <div
          data-testid="scorecard-delta"
          data-tone={deltaTone(change.delta, widget.style.lowerIsBetter === true)}
          title={change.tooltip}
          aria-hidden="true"
          style={{
            fontSize: deltaFontSize,
            lineHeight: 1.3,
            fontWeight: 600,
            fontVariantNumeric: "tabular-nums",
            color: toneColor(deltaTone(change.delta, widget.style.lowerIsBetter === true), theme),
            maxWidth: "100%",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {change.text}
        </div>
      )}
      {suppression && (
        <SuppressionNote suppression={suppression} color={theme.mutedText} fontSize={noteFontSize} testId="scorecard-comparison-note" />
      )}
      {showLabel && (
        <div
          title={label}
          style={{
            fontSize: labelFontSize,
            lineHeight: 1.3,
            fontWeight: 500,
            textTransform: "capitalize",
            color: theme.mutedText,
            maxWidth: "100%",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {label}
        </div>
      )}
      {showSparkline && sparklineGeom && (
        <svg
          data-testid="scorecard-sparkline"
          data-granularity={sparklineMeta?.granularity}
          width={sparklineGeom.width}
          height={sparklineGeom.height}
          viewBox={`0 0 ${sparklineGeom.width} ${sparklineGeom.height}`}
          role="img"
          aria-label={sparklineTitle.replace(/\n/g, ", ")}
          style={{ display: "block", flexShrink: 0, overflow: "visible" }}
        >
          <title>{sparklineTitle}</title>
          {sparklineGeom.current.areaPath && (
            <path
              data-series="current-area"
              d={sparklineGeom.current.areaPath}
              fill={withAlpha(sparklineColor, 0.12)}
              stroke="none"
            />
          )}
          {sparklineGeom.comparison?.linePath && (
            <path
              data-testid="scorecard-sparkline-comparison"
              data-series="comparison"
              d={sparklineGeom.comparison.linePath}
              fill="none"
              stroke={theme.mutedText}
              strokeOpacity={0.75}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {sparklineGeom.comparison && !sparklineGeom.comparison.linePath && sparklineGeom.comparison.points[0] && (
            <circle
              data-testid="scorecard-sparkline-comparison"
              data-series="comparison"
              cx={sparklineGeom.comparison.points[0].x}
              cy={sparklineGeom.comparison.points[0].y}
              r={2}
              fill="none"
              stroke={theme.mutedText}
              strokeOpacity={0.75}
              strokeWidth={1.5}
              strokeDasharray="2 2"
            />
          )}
          {sparklineGeom.current.linePath && (
            <path
              data-testid="scorecard-sparkline-current"
              data-series="current"
              d={sparklineGeom.current.linePath}
              fill="none"
              stroke={sparklineColor}
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {!sparklineGeom.current.linePath && sparklineGeom.current.points[0] && (
            <circle
              data-testid="scorecard-sparkline-current"
              data-series="current"
              cx={sparklineGeom.current.points[0].x}
              cy={sparklineGeom.current.points[0].y}
              r={2.5}
              fill={sparklineColor}
            />
          )}
        </svg>
      )}
    </div>
  );
}
