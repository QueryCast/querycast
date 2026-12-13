import { useDocumentStore } from "../../../document/store";
import { DEFAULT_MOVING_AVERAGE_PERIOD, MAX_MOVING_AVERAGE_PERIOD, MIN_MOVING_AVERAGE_PERIOD, parseMovingAveragePeriod } from "../../../document/trendPeriod";
import type { DataWidget, LegendPosition, MissingDataPolicy, TrendLineKind, WidgetStyle } from "../../../document/types";
import { hasBreakdown } from "../../../query/sql";
import { canUseLogScale, TREND_LINE_LABELS } from "../../../widgets/charts/chartOptions";
import { DEFAULT_MISSING_DATA, missingDataPolicy, type MissingDataChart } from "../../../widgets/charts/missingData";
import { isChartStacked } from "../../../widgets/charts/stacking";
import { chartMeta, hasCategorySeries, isChartType } from "../../../widgets/meta";
import { Select } from "../../ui/Select";
import { Row, Section, SubOptions, TextInput, ToggleRow } from "../controls";
import { useSavedDraft } from "./useSavedDraft";

export const LEGEND_OPTIONS: { value: LegendPosition | "auto"; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "top", label: "Top" },
  { value: "bottom", label: "Bottom" },
  { value: "left", label: "Left" },
  { value: "right", label: "Right" },
];

// Bars draw a missing value as an empty slot whether it breaks or connects, so they offer no "Connect points".
export function missingDataOptions(type: MissingDataChart): { value: MissingDataPolicy; label: string }[] {
  return type !== "bar"
    ? [
        { value: "gap", label: "Line breaks" },
        { value: "zero", label: "Treat as zero" },
        { value: "connect", label: "Connect points" },
      ]
    : [
        { value: "gap", label: "Leave empty" },
        { value: "zero", label: "Treat as zero" },
      ];
}

const TREND_OPTIONS: { value: TrendLineKind | "none"; label: string }[] = [
  { value: "none", label: "None" },
  ...(Object.keys(TREND_LINE_LABELS) as TrendLineKind[]).map((kind) => ({ value: kind, label: TREND_LINE_LABELS[kind] })),
];

// null when the trend line is not a moving average, "" for the default period.
export function savedPeriodOf(style: WidgetStyle): string | null {
  if (style.trendLine?.kind !== "movingAverage") return null;
  return style.trendLine.period === undefined ? "" : String(style.trendLine.period);
}

export function isValidPeriodText(text: string): boolean {
  return text.trim() === "" || parseMovingAveragePeriod(text) !== null;
}

export function periodAfterTyping(text: string, saved: string | null): string | null {
  if (saved === null) return saved;
  if (text.trim() === "") return "";
  const n = parseMovingAveragePeriod(text);
  return n === null ? saved : String(n);
}

export const chartOptionEdits = {
  legendPosition(style: WidgetStyle, value: LegendPosition | "auto"): void {
    if (value === "auto") delete style.legendPosition;
    else style.legendPosition = value;
  },
  logScale(style: WidgetStyle, on: boolean): void {
    if (on) style.logScale = true;
    else delete style.logScale;
  },
  /** The type's own default (Line breaks for lines, Treat as zero for bars) is saved as no key. */
  missingData(style: WidgetStyle, type: MissingDataChart, value: MissingDataPolicy): void {
    if (value === DEFAULT_MISSING_DATA[type]) delete style.missingData;
    else style.missingData = value;
  },
  trendLine(style: WidgetStyle, value: TrendLineKind | "none"): void {
    if (value === "none") delete style.trendLine;
    else style.trendLine = value === "movingAverage" && style.trendLine?.period !== undefined ? { kind: value, period: style.trendLine.period } : { kind: value };
  },
  trendPeriod(style: WidgetStyle, text: string): boolean {
    if (style.trendLine?.kind !== "movingAverage") return false;
    // Assign only on a real change, so retyping the same period records no undo step.
    if (text.trim() === "") {
      if (style.trendLine.period !== undefined) style.trendLine = { kind: "movingAverage" };
      return true;
    }
    const n = parseMovingAveragePeriod(text);
    if (n === null) return false;
    if (style.trendLine.period !== n) style.trendLine = { kind: "movingAverage", period: n };
    return true;
  },
};

export function ChartOptionsSection({ widget }: { widget: DataWidget }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const s = widget.style;
  const type = widget.type;
  const scatter = type === "scatter";
  const lineLike = hasCategorySeries(type);
  const cartesian = isChartType(type) && chartMeta(type).valueAxes === true;
  // A scatter's colour dimension splits points like a breakdown: one trend per colour would crowd the chart.
  const breakdown = hasBreakdown(type, widget.query) || (scatter && widget.query.dimensions.length > 1);
  const stacked = isChartStacked(widget);
  const edit = (recipe: (style: WidgetStyle) => void, key?: string) => updateWidget(widget.id, (w) => recipe(w.style), key);
  // The box shows what is typed until the saved period changes from elsewhere (undo, redo, another trend kind); then it
  // shows the saved one. An invalid entry stays in the box but is never saved.
  // With a breakdown the Period box is hidden; tracking it as "no moving average" drops a draft typed before.
  const savedPeriod = breakdown ? null : savedPeriodOf(s);
  const [periodText, setPeriodDraft] = useSavedDraft(`${widget.id}:trendPeriod`, JSON.stringify(savedPeriod), () => savedPeriod ?? "");
  const setPeriodText = (text: string) => setPeriodDraft(text, JSON.stringify(periodAfterTyping(text, savedPeriod)));
  const periodValid = isValidPeriodText(periodText);

  if (!cartesian) return null;

  return (
    <Section title="Chart options">
      {cartesian && (
        <>
          <ToggleRow
            label={scatter ? "Log scale (Y axis)" : type === "combo" ? "Log scale (both axes)" : "Log scale"}
            checked={Boolean(s.logScale) && canUseLogScale(stacked)}
            disabled={!canUseLogScale(stacked)}
            onChange={(v) => edit((st) => chartOptionEdits.logScale(st, v))}
          />
          {!canUseLogScale(stacked) && (
            <p role="note" className="text-xs leading-snug text-zinc-500">
              Stacked values can't use a log scale: a stack starts at zero, which a log scale can't show.
            </p>
          )}
          {lineLike && (
            <Row label="Missing data">
              <Select
                value={missingDataPolicy(type, s.missingData)}
                onChange={(v) => edit((st) => chartOptionEdits.missingData(st, type, v))}
                ariaLabel="Missing data"
                className="w-[156px]"
                width={200}
                options={missingDataOptions(type)}
              />
            </Row>
          )}
          <Row label="Trend line">
            <Select
              value={breakdown ? "none" : (s.trendLine?.kind ?? "none")}
              disabled={breakdown}
              onChange={(v) => edit((st) => chartOptionEdits.trendLine(st, v))}
              ariaLabel="Trend line"
              className="w-[156px]"
              width={200}
              options={TREND_OPTIONS}
            />
          </Row>
          {breakdown && (
            <p role="note" className="text-xs leading-snug text-zinc-500">
              {scatter
                ? "Trend lines aren't available with a colour dimension. Remove it to add one."
                : "Trend lines aren't available with a breakdown dimension. Remove the breakdown to add one."}
            </p>
          )}
          {!breakdown && s.trendLine?.kind === "movingAverage" && (
            <SubOptions label="Trend line options">
              <Row label="Period" htmlFor={`trend-period-${widget.id}`}>
                <div className="flex w-[156px] flex-col items-end gap-1">
                  <TextInput
                    id={`trend-period-${widget.id}`}
                    inputMode="numeric"
                    placeholder={String(DEFAULT_MOVING_AVERAGE_PERIOD)}
                    aria-invalid={!periodValid || undefined}
                    value={periodText}
                    onChange={(e) => {
                      setPeriodText(e.target.value);
                      const text = e.target.value;
                      edit((st) => void chartOptionEdits.trendPeriod(st, text), "trendPeriod");
                    }}
                  />
                  {!periodValid && <span className="text-[11px] text-red-600">A whole number from {MIN_MOVING_AVERAGE_PERIOD} to {MAX_MOVING_AVERAGE_PERIOD}</span>}
                </div>
              </Row>
            </SubOptions>
          )}
        </>
      )}
    </Section>
  );
}
