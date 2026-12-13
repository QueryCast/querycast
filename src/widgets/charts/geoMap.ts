// Several raw values can name one place ("Australia" and "AU"). Their metric is summed for a sum or a count, and the
// first row's value is kept otherwise (an average of averages would be wrong). A click picks the first raw value, or the
// selected one when the place is part of the cross-filter, so a second click clears it.
import type { GeoSemantic, MetricRef, ScalarValue, Theme } from "../../document/types";
import { semanticOf, isGeoSemantic } from "../../document/fieldSemantics";
import type { MapShapes } from "../../geo/data";
import { placeValue } from "../../geo/place";
import { guessRegionCountry } from "../../geo/regions";
import type { GeoData, LonLat } from "../../geo/types";
import { formatAxisValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { isDarkColor, mixColor, withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import type { ChartModel } from "./ModelRenderer";
import { baseTooltipStyle, DIMMED_OPACITY, escapeHtml, renderTooltipRow, resolveColumnIndex, resolveMetricLabels, toNumericValue } from "./options";

export const WORLD = "world";
export const REGION_COUNTRY_HINT = "Pick the country this field's regions are in";
export const FILLED_FIELD_HINT = "A filled map needs a country or region field";

export const mapName = (scope: string): string => (scope === WORLD ? "qc-world" : `qc-regions-${scope}`);

export const EMPTY_GEO_DATA: GeoData = { regions: [], cities: [] };

/** [[west, south], [east, north]] in degrees. */
export type Bounds = [LonLat, LonLat];

type ScopeProps = Pick<ChartRendererProps, "widget" | "result" | "dimensionFields">;

function geoSemanticOf(props: Pick<ChartRendererProps, "dimensionFields">): GeoSemantic | null {
  const field = props.dimensionFields[0];
  const s = field ? semanticOf(field) : undefined;
  return isGeoSemantic(s) ? s : null;
}

const fillable = (s: GeoSemantic | null): boolean => s === "country" || s === "region";

// A filled map of countries is always the world, whatever `style.mapScope` says: a country map is for region fields.
export function usesWorldMapOnly(type: string, semantic: string | undefined): boolean {
  return type === "filledMap" && semantic === "country";
}

export function needsGeoData(props: Pick<ChartRendererProps, "widget" | "dimensionFields">): boolean {
  const s = geoSemanticOf(props);
  if (props.widget.type === "filledMap" && !fillable(s)) return false;
  return s === "region" || s === "city";
}

export type MapScopePlan = {
  semantic: GeoSemantic | null;
  scope: string | null;
  country?: string;
  hint?: string;
};

const isCountryCode = (s: string | undefined): s is string => typeof s === "string" && /^[A-Z]{2}$/.test(s);

function d0Values(result: ScopeProps["result"]): (string | null)[] {
  const col = resolveColumnIndex(result.columns, "d0", 0);
  return result.rows.map((r) => (r[col] === null || r[col] === undefined ? null : String(r[col])));
}

export function resolveMapScope(props: ScopeProps, geoData: GeoData): MapScopePlan {
  const semantic = geoSemanticOf(props);
  const explicit = props.widget.style.mapScope;
  const filled = props.widget.type === "filledMap";
  const country = isCountryCode(explicit) ? explicit : undefined;
  if (semantic && filled && !fillable(semantic)) return { semantic, scope: null, hint: FILLED_FIELD_HINT };
  switch (semantic) {
    case null:
      return { semantic, scope: null };
    case "country":
      return { semantic, scope: usesWorldMapOnly(props.widget.type, semantic) ? WORLD : (country ?? WORLD) };
    case "latlong":
      return { semantic, scope: country ?? WORLD };
    case "city":
      return country ? { semantic, scope: country, country } : { semantic, scope: WORLD };
    case "region": {
      if (country) return { semantic, scope: country, country };
      if (filled && explicit === WORLD) return { semantic, scope: null, hint: REGION_COUNTRY_HINT };
      const guess = guessRegionCountry(d0Values(props.result), geoData.regions);
      if (!guess) return { semantic, scope: null, hint: REGION_COUNTRY_HINT };
      return { semantic, scope: explicit === WORLD ? WORLD : guess, country: guess };
    }
  }
}

// The world map leaves out Antarctica, which would take a fifth of the height and hold no data.
export function prepareShapes(scope: string, shapes: MapShapes): MapShapes {
  if (scope !== WORLD) return shapes;
  return { ...shapes, features: shapes.features.filter((f) => f.properties.id !== "ATA") };
}

type Box = { w: number; s: number; e: number; n: number };

function ringBox(ring: unknown): Box | null {
  if (!Array.isArray(ring)) return null;
  const box: Box = { w: Infinity, s: Infinity, e: -Infinity, n: -Infinity };
  for (const p of ring as unknown[]) {
    if (!Array.isArray(p) || typeof p[0] !== "number" || typeof p[1] !== "number") continue;
    box.w = Math.min(box.w, p[0]);
    box.e = Math.max(box.e, p[0]);
    box.s = Math.min(box.s, p[1]);
    box.n = Math.max(box.n, p[1]);
  }
  return Number.isFinite(box.w) ? box : null;
}

function polygonBoxes(shapes: MapShapes): Box[] {
  const boxes: Box[] = [];
  for (const f of shapes.features) {
    const g = f.geometry as { type?: string; coordinates?: unknown[] } | null;
    const polygons = g?.type === "Polygon" ? [g.coordinates] : g?.type === "MultiPolygon" ? (g.coordinates ?? []) : [];
    for (const polygon of polygons) {
      const box = Array.isArray(polygon) ? ringBox(polygon[0]) : null;
      if (box) boxes.push(box);
    }
  }
  return boxes;
}

const NEARBY_DEGREES = 2;
const MIN_CLUSTER_SHARE = 0.1;

// Frames the largest cluster of polygons (within 2° of each other) and every cluster at least a tenth its size, so
// far-off islands (Macquarie Island, French Guiana) do not leave a country map mostly empty. A polygon wider than 180°
// crosses the antimeridian and is ignored.
export function shapeBounds(shapes: MapShapes): Bounds | null {
  const boxes = polygonBoxes(shapes).filter((b) => b.e - b.w <= 180);
  if (boxes.length === 0) return null;
  const near = (a: Box, b: Box) =>
    a.w <= b.e + NEARBY_DEGREES && a.e >= b.w - NEARBY_DEGREES && a.s <= b.n + NEARBY_DEGREES && a.n >= b.s - NEARBY_DEGREES;
  const parent = boxes.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) if (near(boxes[i]!, boxes[j]!)) parent[root(i)] = root(j);
  }
  const clusters = new Map<number, { box: Box; area: number }>();
  boxes.forEach((b, i) => {
    const r = root(i);
    const c = clusters.get(r);
    const area = Math.max(1e-6, (b.e - b.w) * (b.n - b.s));
    if (!c) clusters.set(r, { box: { ...b }, area });
    else {
      c.box = { w: Math.min(c.box.w, b.w), s: Math.min(c.box.s, b.s), e: Math.max(c.box.e, b.e), n: Math.max(c.box.n, b.n) };
      c.area += area;
    }
  });
  const largest = Math.max(...[...clusters.values()].map((c) => c.area));
  let frame: Box | null = null;
  for (const { box, area } of clusters.values()) {
    if (area < largest * MIN_CLUSTER_SHARE) continue;
    frame = frame ? { w: Math.min(frame.w, box.w), s: Math.min(frame.s, box.s), e: Math.max(frame.e, box.e), n: Math.max(frame.n, box.n) } : box;
  }
  return [[frame!.w, frame!.s], [frame!.e, frame!.n]];
}

// What ECharts frames when a map has no `boundingCoords` (the world map).
export function shapeExtent(shapes: MapShapes): Bounds | null {
  const boxes = polygonBoxes(shapes);
  if (boxes.length === 0) return null;
  const w = Math.min(...boxes.map((b) => b.w));
  const s = Math.min(...boxes.map((b) => b.s));
  const e = Math.max(...boxes.map((b) => b.e));
  const n = Math.max(...boxes.map((b) => b.n));
  return [[w, s], [e, n]];
}

export function featureNames(shapes: MapShapes): Map<string, string> {
  return new Map(shapes.features.map((f) => [f.properties.id, f.properties.name]));
}

export function bubbleSizeRange(width: number, height: number): [min: number, max: number] {
  const max = Math.round(Math.max(10, Math.min(44, Math.min(width, height) / 7)));
  return [Math.max(4, Math.round(max / 5)), max];
}

export type MapGroup = {
  key: string;
  // Country ADM0_A3 or ISO 3166-2; null for a city or a coordinate.
  id: string | null;
  name: string;
  point: LonLat;
  raws: ScalarValue[];
  // m0 (area colour or bubble size) and m1 (bubble colour).
  values: [number | null, number | null];
  selected: boolean;
};

export type GeoMapModel = ChartModel & {
  scope: string | null;
  hint?: string;
  groups: MapGroup[];
  unplaced: string[];
};

const NOTE_EXAMPLES = 3;
const NOTE_EXAMPLES_MAX_CHARS = 40;

export function unplacedNote(unplaced: readonly string[]): string | null {
  if (unplaced.length === 0) return null;
  const head = `${unplaced.length} location${unplaced.length === 1 ? "" : "s"} not on the map`;
  if (unplaced.length > NOTE_EXAMPLES) return head;
  const list = unplaced.join(", ");
  return list.length <= NOTE_EXAMPLES_MAX_CHARS ? `${head}: ${list}` : head;
}

const additive = (m: MetricRef | undefined): boolean => m !== undefined && (m.agg === "sum" || m.agg === "count" || m.fieldId === "*");

const tint = (a: string, b: string, t: number): string => mixColor(a, b, t, withAlpha(b, t));

// The low end is tinted more on a dark surface and for bubbles (which sit on grey land), so the lowest value never
// reads as "no data".
const scaleColors = (theme: Theme, kind: "area" | "bubble"): [string, string] => {
  const share = (isDarkColor(theme.surface) ? 0.34 : 0.16) + (kind === "bubble" ? 0.14 : 0);
  return [tint(theme.surface, theme.accent, share), theme.accent];
};
const landColor = (theme: Theme): string => tint(theme.surface, theme.mutedText, isDarkColor(theme.surface) ? 0.12 : 0.16);

type PlanOptions = {
  // A bubble outside a country map's bounds is not on the map.
  bounds?: Bounds | null;
  extent?: Bounds | null;
  names?: ReadonlyMap<string, string>;
};

const inBounds = (p: LonLat, b: Bounds, margin = 1): boolean =>
  p[0] >= b[0][0] - margin && p[0] <= b[1][0] + margin && p[1] >= b[0][1] - margin && p[1] <= b[1][1] + margin;

function emptyModel(scope: string | null, hint?: string): GeoMapModel {
  return { option: {}, empty: true, scope, groups: [], unplaced: [], note: null, ...(hint && { hint }) };
}

type MapItem = { name: string; value: number | number[]; group: number; symbolSize?: number; itemStyle?: { opacity: number } };

const groupOf = (data: unknown): number | null => {
  const g = (data as { group?: unknown } | null | undefined)?.group;
  return typeof g === "number" ? g : null;
};

export function planMap(props: ChartRendererProps, geoData: GeoData, options: PlanOptions = {}): GeoMapModel {
  const { widget, result, theme, width, height, selectedValues } = props;
  const filled = widget.type === "filledMap";
  const plan = resolveMapScope(props, geoData);
  if (plan.hint === FILLED_FIELD_HINT) return emptyModel(null, FILLED_FIELD_HINT);
  // No rows (a filter that matches nothing) means no data, not "pick the country". Only a filled region map set to World
  // keeps its setup hint, because no data would make that map useful.
  if (result.rows.length === 0 && !(filled && widget.style.mapScope === WORLD)) return emptyModel(plan.scope);
  if (!plan.scope) return emptyModel(null, plan.hint);
  if (result.rows.length === 0) return emptyModel(plan.scope);
  const semantic = plan.semantic!;
  const scope = plan.scope;

  const d0 = resolveColumnIndex(result.columns, "d0", 0);
  const dims = widget.query.dimensions.length;
  const m0 = resolveColumnIndex(result.columns, "m0", dims);
  const m1 = widget.query.metrics.length > 1 ? resolveColumnIndex(result.columns, "m1", dims + 1) : -1;
  const metrics = widget.query.metrics;
  const sums = [additive(metrics[0]), additive(metrics[1])];
  const selected = new Set(selectedValues);
  const checkBounds = !filled && scope !== WORLD ? options.bounds : null;

  const groups: MapGroup[] = [];
  const byKey = new Map<string, MapGroup>();
  const unplaced: string[] = [];
  const seenUnplaced = new Set<string>();
  for (const row of result.rows) {
    const raw = row[d0] as ScalarValue;
    // Blank, or only separators: a Lat/long field built from empty coordinates reads ", ".
    if (raw === null || raw === undefined || /^[\s,;()]*$/.test(String(raw))) continue;
    const text = String(raw);
    let place = placeValue(semantic, text, geoData, { country: plan.country });
    if (place && checkBounds && !inBounds(place.point, checkBounds)) place = null;
    if (!place) {
      if (!seenUnplaced.has(text)) {
        seenUnplaced.add(text);
        unplaced.push(text);
      }
      continue;
    }
    const key = place.id ?? `${place.point[0]},${place.point[1]}`;
    const values = [toNumericValue(row[m0]), m1 >= 0 ? toNumericValue(row[m1]) : null] as const;
    let group = byKey.get(key);
    if (!group) {
      group = { key, id: place.id, name: place.name, point: place.point, raws: [], values: [values[0], values[1]], selected: false };
      byKey.set(key, group);
      groups.push(group);
    } else {
      for (const i of [0, 1] as const) {
        if (!sums[i] || values[i] === null) continue;
        group.values[i] = (group.values[i] ?? 0) + values[i]!;
      }
    }
    group.raws.push(raw);
    if (selected.has(raw)) group.selected = true;
  }

  const labels = resolveMetricLabels(props);
  const formats = metrics.map((m, i) => resolveMetricFormat(m, props.metricFields[i] ?? null, widget.style));
  const fmt = (i: number, v: number | null) => formatMetricValue(v, props.metricFields[i] ?? null, formats[i] ?? widget.style);
  const fmtShort = (i: number, v: number) => formatAxisValue(v, props.metricFields[i] ?? null, formats[i] ?? widget.style);
  const anySelected = groups.some((g) => g.selected);
  const dimmed = (g: MapGroup) => anySelected && !g.selected;
  const [low, high] = scaleColors(theme, filled ? "area" : "bubble");
  const land = landColor(theme);
  const showScale = width >= 280 && height >= 200;
  const tooltip = {
    ...baseTooltipStyle(theme),
    trigger: "item" as const,
    formatter: (raw: unknown) => {
      const params = raw as { data?: unknown; name?: string; color?: unknown };
      const g = groupOf(params.data);
      if (g === null) {
        const name = (params.name && options.names?.get(params.name)) ?? "";
        return name ? `<div style="font-weight:600;">${escapeHtml(name)}</div>` : "";
      }
      const group = groups[g]!;
      const color = typeof params.color === "string" ? params.color : high;
      const rows = metrics.map((_, i) => (i > 1 ? "" : renderTooltipRow(color, labels[i] ?? "", fmt(i, group.values[i as 0 | 1]), theme))).join("");
      return `<div style="font-weight:600;margin-bottom:2px;">${escapeHtml(group.name)}</div>${rows}`;
    },
  };
  const aspectScale = aspectScaleFor(scope, options.bounds ?? null);
  // A country map frames its main land (see `shapeBounds`); the world frames every shape.
  const framed = scope !== WORLD && options.bounds ? options.bounds : null;
  // Bubbles scale with the map's drawn height, not the card's: a world map in a tall phone card fills half of it.
  const [minPx, maxPx] = bubbleSizeRange(width, drawnMapHeight(width, height, framed ?? options.extent ?? null, aspectScale));
  const pad = filled ? 8 : Math.max(8, Math.ceil(maxPx / 2) + 2);
  const frame = framed ? { boundingCoords: [[framed[0][0], framed[1][1]], [framed[1][0], framed[0][1]]] } : {};
  const layoutBox = fitMap(
    { left: pad, right: pad, top: pad, bottom: Math.max(pad, showScale ? 30 : 8) },
    width,
    height,
    framed ?? options.extent ?? null,
    aspectScale,
  );
  const scale = (i: number, values: (number | null)[], dimension?: number) => {
    const present = values.filter((v): v is number => v !== null);
    if (present.length === 0) return undefined;
    const min = Math.min(...present);
    const max = Math.max(...present);
    return {
      type: "continuous" as const,
      min: min === max ? max - (Math.abs(max) || 1) : min,
      max,
      seriesIndex: 0,
      ...(dimension !== undefined && { dimension }),
      inRange: { color: [low, high] },
      show: showScale,
      calculable: false,
      orient: "horizontal" as const,
      left: 8,
      bottom: 6,
      itemWidth: 10,
      itemHeight: 90,
      text: [fmtShort(i, max), fmtShort(i, min)],
      formatter: (v: unknown) => (typeof v === "number" ? fmtShort(i, v) : String(v)),
      textGap: 6,
      textStyle: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 11 },
    };
  };
  const note = unplacedNote(unplaced);
  const hitTest = (event: { data?: unknown }) => {
    const g = groupOf(event.data);
    const group = g === null ? undefined : groups[g];
    if (!group) return null;
    return { category: group.raws.find((r) => selected.has(r)) ?? group.raws[0]! };
  };
  const base = { scope, groups, unplaced, note, hitTest };

  if (filled) {
    const data: MapItem[] = groups.map((g, i) => ({
      name: g.id!,
      value: g.values[0] ?? Number.NaN,
      group: i,
      ...(dimmed(g) && { itemStyle: { opacity: DIMMED_OPACITY } }),
    }));
    const visualMap = scale(0, groups.map((g) => g.values[0]));
    const option: ChartOption = {
      tooltip,
      ...(visualMap && { visualMap }),
      series: [
        {
          type: "map",
          map: mapName(scope),
          nameProperty: "id",
          roam: false,
          selectedMode: false,
          aspectScale,
          ...frame,
          ...layoutBox,
          label: { show: false },
          itemStyle: { areaColor: land, borderColor: theme.surface, borderWidth: 0.6 },
          // Keep the area's colour on hover (ECharts' default is yellow); outline it instead.
          emphasis: { label: { show: false }, itemStyle: { areaColor: null as unknown as string, color: null as unknown as string, borderColor: theme.text, borderWidth: 1 } },
          data,
        },
      ],
    };
    return { ...base, option };
  }

  const maxSize = Math.max(0, ...groups.map((g) => g.values[0] ?? 0));
  const sizeOf = (v: number | null) => (v === null || v <= 0 || maxSize <= 0 ? minPx : Math.max(minPx, maxPx * Math.sqrt(v / maxSize)));
  const hasColour = metrics.length > 1;
  const order = groups.map((g, i) => ({ g, i })).sort((a, b) => (b.g.values[0] ?? -Infinity) - (a.g.values[0] ?? -Infinity));
  const opacity = 0.82;
  const data: MapItem[] = order.map(({ g, i }) => ({
    name: g.name,
    value: [g.point[0], g.point[1], g.values[0] ?? Number.NaN, ...(hasColour ? [g.values[1] ?? Number.NaN] : [])],
    group: i,
    symbolSize: sizeOf(g.values[0]),
    ...(dimmed(g) && { itemStyle: { opacity: opacity * DIMMED_OPACITY } }),
  }));
  const visualMap = hasColour ? scale(1, groups.map((g) => g.values[1]), 3) : undefined;
  const option: ChartOption = {
    tooltip,
    ...(visualMap && { visualMap }),
    geo: {
      map: mapName(scope),
      roam: false,
      silent: true,
      aspectScale,
      ...frame,
      ...layoutBox,
      label: { show: false },
      itemStyle: { areaColor: land, borderColor: theme.surface, borderWidth: 0.6 },
      emphasis: { disabled: true },
      tooltip: { show: false },
    },
    series: [
      {
        type: "scatter",
        coordinateSystem: "geo",
        itemStyle: { ...(!hasColour && { color: theme.accent }), opacity, borderColor: theme.surface, borderWidth: 1 },
        emphasis: { scale: 1.15, itemStyle: { borderColor: theme.text, borderWidth: 1.2 } },
        data,
      },
    ],
  };
  return { ...base, option };
}

type MapBox = { left: number; right: number; top: number; bottom: number };

// ECharts stretches a map to fill a box given by all four edges, so a narrow card squashes it; given a centre and a
// size it keeps the map's shape.
export function fitMap(box: MapBox, width: number, height: number, bounds: Bounds | null, aspectScale: number): MapBox | { layoutCenter: [number, number]; layoutSize: number } {
  const w = width - box.left - box.right;
  const h = height - box.top - box.bottom;
  const spanX = bounds ? bounds[1][0] - bounds[0][0] : 0;
  const spanY = bounds ? bounds[1][1] - bounds[0][1] : 0;
  if (w <= 0 || h <= 0 || spanX <= 0 || spanY <= 0) return box;
  const aspect = (spanX / spanY) * aspectScale;
  const size = aspect > 1 ? Math.min(w, h * aspect) : Math.min(h, w / aspect);
  return { layoutCenter: [box.left + w / 2, box.top + h / 2], layoutSize: size };
}

function drawnMapHeight(width: number, height: number, bounds: Bounds | null, aspectScale: number): number {
  const aspect = bounds ? ((bounds[1][0] - bounds[0][0]) / (bounds[1][1] - bounds[0][1])) * aspectScale : 0;
  return aspect > 0 && Number.isFinite(aspect) ? Math.min(height, width / aspect) : height;
}

// ECharts draws longitude and latitude on equal axes times `aspectScale`. The world keeps ECharts' 0.75; a country map
// uses the cosine of its middle latitude, so it is not stretched.
function aspectScaleFor(scope: string, bounds: Bounds | null): number {
  if (scope === WORLD || !bounds) return 0.75;
  const mid = (bounds[0][1] + bounds[1][1]) / 2;
  return Math.min(1, Math.max(0.4, Math.cos((mid * Math.PI) / 180)));
}
