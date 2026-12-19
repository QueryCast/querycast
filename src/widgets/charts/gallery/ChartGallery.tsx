// Dev-only gallery with canned results, for screenshots. `?theme=<id>` after the hash switches theme.
import { useState } from "react";
import { themeById } from "../../../document/themes";
import type { NumericRange, ScalarValue } from "../../../document/types";
import { metricLabel } from "../../format";
import { RENDERERS } from "../../registry";
import { items as basicItems } from "./basic";
import { items as distributionItems } from "./distribution";
import { items as firstSliceItems } from "./firstSlices";
import { items as heatmapItems } from "./heatmap";
import { items as mapItems } from "./maps";
import { items as pivotItems } from "./pivot";
import type { GalleryItem } from "./types";

const ALL: GalleryItem[] = [...basicItems, ...distributionItems, ...heatmapItems, ...pivotItems, ...mapItems, ...firstSliceItems];

function Card({ item, themeId }: { item: GalleryItem; themeId: string }) {
  const theme = themeById(themeId);
  const Renderer = RENDERERS[item.widget.type];
  const [selected, setSelected] = useState<ScalarValue[]>([]);
  const [selectedRange, setSelectedRange] = useState<NumericRange | null>(null);
  const [last, setLast] = useState("");
  const width = item.width ?? 480;
  const height = item.height ?? 300;
  return (
    <figure
      data-gallery-item={item.title}
      style={{ margin: 0, background: theme.surface, border: `1px solid ${theme.border}`, borderRadius: theme.radius, padding: 12, color: theme.text, fontFamily: theme.fontFamily }}
    >
      <figcaption style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
        {item.title}
        <span data-last-click style={{ marginLeft: 8, fontWeight: 400, fontSize: 11, color: theme.mutedText }}>{last}</span>
      </figcaption>
      {Renderer ? (
        <Renderer
          widget={item.widget}
          result={item.result}
          dimensionFields={item.dimensionFields}
          metricFields={item.metricFields}
          metricLabels={item.widget.query.metrics.map((m, i) => metricLabel(m, item.metricFields[i] ?? null))}
          theme={theme}
          selectedValues={selected}
          selectedRange={selectedRange}
          onElementClick={(value, _additive, second) => {
            setSelected((s) => (s.length === 1 && s[0] === value ? [] : [value]));
            setLast(`click ${String(value)}${second !== undefined ? ` · ${String(second)}` : ""}`);
          }}
          onElementRangeClick={(range) => {
            setSelectedRange((r) => (r && r.from === range.from && r.to === range.to ? null : range));
            setLast(`range ${range.from}–${range.to}`);
          }}
          onElementContextMenu={(value, _x, _y, breakdown) => setLast(`menu ${String(value)}${breakdown !== undefined ? ` · ${String(breakdown)}` : ""}`)}
          onElementRangeContextMenu={(range, _x, _y, breakdown) => {
            setLast(`menu ${range.from}–${range.to}${breakdown !== undefined ? ` · ${String(breakdown)}` : ""}`);
            return true;
          }}
          width={width}
          height={height}
        />
      ) : (
        <div>No renderer for {item.widget.type}</div>
      )}
    </figure>
  );
}

export default function ChartGallery() {
  const themeId = new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("theme") ?? "clean";
  const theme = themeById(themeId);
  return (
    <div style={{ minHeight: "100vh", background: theme.background, padding: 24, display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
      {ALL.map((item) => (
        <Card key={item.title} item={item} themeId={themeId} />
      ))}
    </div>
  );
}
