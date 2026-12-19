import { useState } from "react";
import { useDocumentStore } from "../../../document/store";
import type { DataWidget, HistogramDisplay, WidgetStyle } from "../../../document/types";
import { MAX_HISTOGRAM_BIN_COUNT, MIN_HISTOGRAM_BIN_COUNT } from "../../../query/histogramQuery";
import { hasBreakdown } from "../../../query/sql";
import { Row, Section, Segmented, TextInput } from "../controls";
import { parseNumberText, useSavedDraft } from "./useSavedDraft";

export type HistogramBinMode = "auto" | "count" | "width";

export function histogramBinModeOf(style: Pick<WidgetStyle, "histogramBinCount" | "histogramBinWidth">): HistogramBinMode {
  if (style.histogramBinWidth !== undefined) return "width";
  if (style.histogramBinCount !== undefined) return "count";
  return "auto";
}

export function parseHistogramBinCount(text: string): { ok: true; value: number | undefined } | { ok: false; issue: string } {
  const n = parseNumberText(text);
  if (n === undefined) return { ok: true, value: undefined };
  if (n === null || !Number.isInteger(n) || n < MIN_HISTOGRAM_BIN_COUNT || n > MAX_HISTOGRAM_BIN_COUNT) {
    return { ok: false, issue: `Enter a whole number from ${MIN_HISTOGRAM_BIN_COUNT} to ${MAX_HISTOGRAM_BIN_COUNT}.` };
  }
  return { ok: true, value: n };
}

export function parseHistogramBinWidth(text: string): { ok: true; value: number | undefined } | { ok: false; issue: string } {
  const n = parseNumberText(text);
  if (n === undefined) return { ok: true, value: undefined };
  if (n === null || n <= 0) {
    return { ok: false, issue: "Bin width must be above 0." };
  }
  return { ok: true, value: n };
}

export const histogramStyleEdits = {
  mode(style: WidgetStyle, mode: HistogramBinMode): void {
    if (mode === "auto") {
      delete style.histogramBinCount;
      delete style.histogramBinWidth;
    } else if (mode === "count") {
      delete style.histogramBinWidth;
    } else {
      delete style.histogramBinCount;
    }
  },
  binCount(style: WidgetStyle, value: number | undefined): void {
    delete style.histogramBinWidth;
    if (value === undefined) delete style.histogramBinCount;
    else style.histogramBinCount = value;
  },
  binWidth(style: WidgetStyle, value: number | undefined): void {
    delete style.histogramBinCount;
    if (value === undefined) delete style.histogramBinWidth;
    else style.histogramBinWidth = value;
  },
  display(style: WidgetStyle, mode: HistogramDisplay): void {
    if (mode === "overlaid") style.histogramDisplay = "overlaid";
    else delete style.histogramDisplay;
  },
};

export function HistogramStyleSection({ widget }: { widget: DataWidget }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const style = widget.style;
  const savedMode = histogramBinModeOf(style);
  const [pickedMode, setPickedMode] = useState<{ widgetId: string; saved: HistogramBinMode; mode: HistogramBinMode } | null>(null);
  const mode =
    pickedMode && pickedMode.widgetId === widget.id && pickedMode.saved === savedMode ? pickedMode.mode : savedMode;

  const savedCountKey = JSON.stringify(style.histogramBinCount ?? null);
  const [countText, setCountDraft] = useSavedDraft(
    `${widget.id}:histCount`,
    savedCountKey,
    () => (style.histogramBinCount === undefined ? "" : String(style.histogramBinCount)),
  );
  const countParsed = parseHistogramBinCount(countText);

  const savedWidthKey = JSON.stringify(style.histogramBinWidth ?? null);
  const [widthText, setWidthDraft] = useSavedDraft(
    `${widget.id}:histWidth`,
    savedWidthKey,
    () => (style.histogramBinWidth === undefined ? "" : String(style.histogramBinWidth)),
  );
  const widthParsed = parseHistogramBinWidth(widthText);

  const breakdown = hasBreakdown(widget.type, widget.query);

  const switchMode = (next: HistogramBinMode) => {
    const clearsSaved =
      (next === "auto" && savedMode !== "auto") ||
      (next === "count" && style.histogramBinWidth !== undefined) ||
      (next === "width" && style.histogramBinCount !== undefined);
    setPickedMode({ widgetId: widget.id, saved: clearsSaved ? "auto" : savedMode, mode: next });
    if (clearsSaved) updateWidget(widget.id, (w) => histogramStyleEdits.mode(w.style, next));
  };

  return (
    <Section title="Histogram">
      <Row label="Bins">
        <div className="w-[176px]">
          <Segmented<HistogramBinMode>
            ariaLabel="Binning mode"
            value={mode}
            onChange={switchMode}
            options={[
              { value: "auto", label: "Auto" },
              { value: "count", label: "Count" },
              { value: "width", label: "Width" },
            ]}
          />
        </div>
      </Row>
      {mode === "count" && (
        <>
          <Row label="Bin count" htmlFor={`hist-count-${widget.id}`}>
            <TextInput
              id={`hist-count-${widget.id}`}
              className="w-[156px]"
              inputMode="numeric"
              placeholder="Auto"
              aria-invalid={!countParsed.ok || undefined}
              value={countText}
              onChange={(e) => {
                const text = e.target.value;
                const parsed = parseHistogramBinCount(text);
                let nextKey = savedCountKey;
                if (parsed.ok) {
                  nextKey = JSON.stringify(parsed.value ?? null);
                  if (parsed.value === undefined) setPickedMode({ widgetId: widget.id, saved: "auto", mode: "count" });
                  if (nextKey !== savedCountKey) {
                    updateWidget(widget.id, (w) => histogramStyleEdits.binCount(w.style, parsed.value), "hist:count");
                  }
                }
                setCountDraft(text, nextKey);
              }}
            />
          </Row>
          {!countParsed.ok && (
            <p role="alert" className="text-xs leading-snug text-amber-700">
              {countParsed.issue} Not saved until fixed.
            </p>
          )}
        </>
      )}
      {mode === "width" && (
        <>
          <Row label="Bin width" htmlFor={`hist-width-${widget.id}`}>
            <TextInput
              id={`hist-width-${widget.id}`}
              className="w-[156px]"
              inputMode="decimal"
              placeholder="Auto"
              aria-invalid={!widthParsed.ok || undefined}
              value={widthText}
              onChange={(e) => {
                const text = e.target.value;
                const parsed = parseHistogramBinWidth(text);
                let nextKey = savedWidthKey;
                if (parsed.ok) {
                  nextKey = JSON.stringify(parsed.value ?? null);
                  if (parsed.value === undefined) setPickedMode({ widgetId: widget.id, saved: "auto", mode: "width" });
                  if (nextKey !== savedWidthKey) {
                    updateWidget(widget.id, (w) => histogramStyleEdits.binWidth(w.style, parsed.value), "hist:width");
                  }
                }
                setWidthDraft(text, nextKey);
              }}
            />
          </Row>
          {!widthParsed.ok && (
            <p role="alert" className="text-xs leading-snug text-amber-700">
              {widthParsed.issue} Not saved until fixed.
            </p>
          )}
        </>
      )}
      {breakdown && (
        <Row label="Series">
          <div className="w-[176px]">
            <Segmented<HistogramDisplay>
              ariaLabel="Breakdown display"
              value={style.histogramDisplay ?? "stacked"}
              onChange={(v) => updateWidget(widget.id, (w) => histogramStyleEdits.display(w.style, v))}
              options={[
                { value: "stacked", label: "Stacked" },
                { value: "overlaid", label: "Overlaid" },
              ]}
            />
          </div>
        </Row>
      )}
    </Section>
  );
}
