import { useState } from "react";
import type { ColorToken } from "../../../document/colors";
import { useDocumentStore } from "../../../document/store";
import type { ColorRef, DataWidget, GaugeDisplay, WidgetStyle } from "../../../document/types";
import { gaugeTargetSource } from "../../../widgets/charts/gauge";
import { Icon } from "../../ui/Icon";
import { ColorField } from "../ColorField";
import { MiniButton, Row, Section, Segmented, TextInput } from "../controls";

export const MAX_GAUGE_BANDS = 2;
const BAND_TOKENS: readonly ColorToken[] = ["negative", "warning", "positive", "accent", "mutedText"];
const NEW_BAND_COLORS: ColorRef[] = ["negative", "warning"];
const actionClass = "text-xs text-indigo-700 hover:underline disabled:text-zinc-400";

// Text as typed, so a half-typed number is not lost.
export type GaugeDraft = { min: string; max: string; target: string; bands: { to: string; color: ColorRef }[] };
type GaugeRangeStyle = Pick<WidgetStyle, "gaugeMin" | "gaugeMax" | "gaugeTarget" | "gaugeBands">;

const textOf = (n: number | undefined) => (n === undefined ? "" : String(n));

export function gaugeDraftOf(style: GaugeRangeStyle): GaugeDraft {
  return {
    min: textOf(style.gaugeMin),
    max: textOf(style.gaugeMax),
    target: textOf(style.gaugeTarget),
    bands: (style.gaugeBands ?? []).map((b) => ({ to: String(b.to), color: b.color })),
  };
}

const parseNumber = (text: string): number | null | undefined => {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
};

// Mirrors the report validator (finite numbers, min below max, bands in increasing order), which would otherwise reject
// the saved report.
export function parseGaugeDraft(draft: GaugeDraft): { ok: true; style: GaugeRangeStyle } | { ok: false; issue: string; where: "range" | "bands" } {
  const min = parseNumber(draft.min);
  const max = parseNumber(draft.max);
  const target = parseNumber(draft.target);
  if (min === null) return { ok: false, issue: "Min must be a number.", where: "range" };
  if (max === null) return { ok: false, issue: "Max must be a number.", where: "range" };
  if (min !== undefined && max !== undefined && min >= max) return { ok: false, issue: "Max must be above min.", where: "range" };
  if (target === null) return { ok: false, issue: "Target must be a number.", where: "range" };
  const bands: { to: number; color: ColorRef }[] = [];
  for (const [i, band] of draft.bands.entries()) {
    const to = parseNumber(band.to);
    if (to === undefined) return { ok: false, issue: `Enter where band ${i + 1} ends.`, where: "bands" };
    if (to === null) return { ok: false, issue: `Band ${i + 1} must end at a number.`, where: "bands" };
    const prev = bands[i - 1];
    if (prev && to <= prev.to) return { ok: false, issue: `Band ${i + 1} must end above band ${i}.`, where: "bands" };
    bands.push({ to, color: band.color });
  }
  return {
    ok: true,
    style: {
      ...(min !== undefined && { gaugeMin: min }),
      ...(max !== undefined && { gaugeMax: max }),
      ...(target !== undefined && { gaugeTarget: target }),
      ...(bands.length > 0 && { gaugeBands: bands }),
    },
  };
}

export function applyGaugeRange(style: WidgetStyle, next: GaugeRangeStyle): void {
  for (const key of ["gaugeMin", "gaugeMax", "gaugeTarget", "gaugeBands"] as const) {
    if (next[key] === undefined) delete style[key];
    else (style as Record<string, unknown>)[key] = next[key];
  }
}

const rangeKey = (style: GaugeRangeStyle) => JSON.stringify([style.gaugeMin, style.gaugeMax, style.gaugeTarget, style.gaugeBands]);

export function gaugeTargetNote(source: ReturnType<typeof gaugeTargetSource>, hasFixed: boolean): string {
  if (source === "metric") return hasFixed ? "The Target metric in the Data tab is used; this number applies without it." : "The Target metric in the Data tab is the target.";
  return source === "fixed" ? "This number is the target. A Target metric in the Data tab would replace it." : "No target. Enter a number, or add a Target metric in the Data tab.";
}

export function GaugeStyleSection({ widget }: { widget: DataWidget }) {
  const theme = useDocumentStore((s) => s.report.theme);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const style = widget.style;
  const saved = rangeKey(style);
  // The draft lives until the saved range changes under it (undo, another editor), so typing keeps its exact text.
  const [draft, setDraft] = useState<{ widgetId: string; saved: string; value: GaugeDraft } | null>(null);
  const current = draft && draft.widgetId === widget.id && draft.saved === saved ? draft.value : gaugeDraftOf(style);
  const parsed = parseGaugeDraft(current);

  const edit = (next: GaugeDraft, coalesce?: string) => {
    const result = parseGaugeDraft(next);
    let nextSaved = saved;
    if (result.ok) {
      nextSaved = rangeKey(result.style);
      if (nextSaved !== saved) updateWidget(widget.id, (w) => applyGaugeRange(w.style, result.style), coalesce);
    }
    setDraft({ widgetId: widget.id, saved: nextSaved, value: next });
  };
  const editBand = (i: number, patch: Partial<GaugeDraft["bands"][number]>, coalesce?: string) =>
    edit({ ...current, bands: current.bands.map((b, j) => (j === i ? { ...b, ...patch } : b)) }, coalesce);

  return (
    <>
      <Section title="Gauge">
        <Segmented<GaugeDisplay>
          ariaLabel="Display"
          value={style.gaugeDisplay ?? "gauge"}
          onChange={(v) =>
            updateWidget(widget.id, (w) => {
              if (v === "bullet") w.style.gaugeDisplay = "bullet";
              else delete w.style.gaugeDisplay;
            })
          }
          options={[
            { value: "gauge", label: "Gauge" },
            { value: "bullet", label: "Bullet" },
          ]}
        />
        <Row label="Min" htmlFor={`gauge-min-${widget.id}`}>
          <TextInput
            id={`gauge-min-${widget.id}`}
            className="w-[156px]"
            inputMode="decimal"
            placeholder="0"
            value={current.min}
            onChange={(e) => edit({ ...current, min: e.target.value }, "gauge:min")}
          />
        </Row>
        <Row label="Max" htmlFor={`gauge-max-${widget.id}`}>
          <TextInput
            id={`gauge-max-${widget.id}`}
            className="w-[156px]"
            inputMode="decimal"
            placeholder="Auto"
            value={current.max}
            onChange={(e) => edit({ ...current, max: e.target.value }, "gauge:max")}
          />
        </Row>
        <Row label="Target" htmlFor={`gauge-target-${widget.id}`}>
          <TextInput
            id={`gauge-target-${widget.id}`}
            className="w-[156px]"
            inputMode="decimal"
            placeholder="None"
            value={current.target}
            onChange={(e) => edit({ ...current, target: e.target.value }, "gauge:target")}
          />
        </Row>
        <p role="note" className="text-xs leading-snug text-zinc-500">
          {gaugeTargetNote(gaugeTargetSource(widget.query, style), style.gaugeTarget !== undefined)}
        </p>
        {!parsed.ok && parsed.where === "range" && <Issue text={parsed.issue} />}
      </Section>
      <Section
        title="Bands"
        action={
          <button
            type="button"
            className={actionClass}
            disabled={current.bands.length >= MAX_GAUGE_BANDS}
            onClick={() => edit({ ...current, bands: [...current.bands, { to: "", color: NEW_BAND_COLORS[current.bands.length] ?? "accent" }] })}
          >
            Add band
          </button>
        }
      >
        {current.bands.length === 0 && <p className="text-xs leading-snug text-zinc-500">No bands: the value is drawn in the accent colour.</p>}
        {current.bands.map((band, i) => (
          <div key={i} role="group" aria-label={`Band ${i + 1}`} className="flex flex-col gap-2 rounded-md border border-zinc-200 bg-white p-2">
            <div className="flex items-center gap-2">
              <label htmlFor={`gauge-band-${widget.id}-${i}`} className="shrink-0 text-[13px] text-zinc-600">
                Band {i + 1} up to
              </label>
              <TextInput
                id={`gauge-band-${widget.id}-${i}`}
                inputMode="decimal"
                placeholder="Value"
                value={band.to}
                onChange={(e) => editBand(i, { to: e.target.value }, `gauge:band:${i}:to`)}
              />
              <MiniButton label={`Remove band ${i + 1}`} onClick={() => edit({ ...current, bands: current.bands.filter((_, j) => j !== i) })} danger>
                <Icon name="x" size={14} />
              </MiniButton>
            </div>
            <ColorField
              label={`Band ${i + 1} colour`}
              value={band.color}
              theme={theme}
              tokens={BAND_TOKENS}
              onChange={(ref, coalesce) => editBand(i, { color: ref }, coalesce ? `gauge:band:${i}:color` : undefined)}
            />
          </div>
        ))}
        {!parsed.ok && parsed.where === "bands" && <Issue text={parsed.issue} />}
      </Section>
    </>
  );
}

function Issue({ text }: { text: string }) {
  return (
    <p role="alert" className="text-xs leading-snug text-amber-700">
      {text} Not saved until fixed.
    </p>
  );
}
