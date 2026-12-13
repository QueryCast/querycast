import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { themeById } from "../../document/themes";
import type { ChartType, DataWidget, Field, GeoSemantic, MetricRef, WidgetStyle } from "../../document/types";
import { MAP_DATA_BASE_PATH, type MapShapes } from "../../geo/data";
import type { CityRecord, GeoData, RegionRecord } from "../../geo/types";
import type { ChartRendererProps } from "../types";
import { bubbleSizeRange, mapName, needsGeoData, planMap, prepareShapes, resolveMapScope, shapeBounds, usesWorldMapOnly } from "./geoMap";
import { DIMMED_OPACITY } from "./options";

const read = <T>(path: string): T =>
  JSON.parse(readFileSync(new URL(`../../../public${MAP_DATA_BASE_PATH}/${path}`, import.meta.url), "utf8")) as T;
const data: GeoData = { regions: read<RegionRecord[]>("regions-index.json"), cities: read<CityRecord[]>("cities.json") };
const world = read<MapShapes>("world.json");
const australia = read<MapShapes>("regions/AU.json");

const theme = themeById("clean");
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", semantic: "currency" };
const margin: Field = { id: "margin", sourceName: "margin", name: "Margin", type: "number", role: "metric", semantic: "percent" };
const geoField = (semantic: GeoSemantic): Field => ({ id: "place", sourceName: "place", name: "Place", type: "text", role: "dimension", semantic });

function props(
  type: Extract<ChartType, "filledMap" | "bubbleMap">,
  semantic: GeoSemantic,
  rows: unknown[][],
  opts: { style?: WidgetStyle; metrics?: MetricRef[]; selected?: string[]; width?: number; height?: number } = {},
): ChartRendererProps {
  const metrics = opts.metrics ?? [{ fieldId: "revenue", agg: "sum" }];
  const widget: DataWidget = {
    id: "w",
    type,
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 10 },
    query: { dimensions: [{ fieldId: "place" }], metrics, filters: [], sort: [] },
    style: opts.style ?? {},
  };
  const metricFields = metrics.map((m) => (m.fieldId === "revenue" ? revenue : m.fieldId === "margin" ? margin : null));
  return {
    widget,
    result: { columns: ["d0", ...metrics.map((_, i) => `m${i}`)], rows },
    dimensionFields: [geoField(semantic)],
    metricFields,
    metricLabels: metrics.map((m) => (m.fieldId === "margin" ? "Margin" : m.fieldId === "*" ? "Record count" : "Revenue")),
    theme,
    selectedValues: opts.selected ?? [],
    onElementClick: () => {},
    width: opts.width ?? 480,
    height: opts.height ?? 300,
  };
}

type Loose = any;
const series = (model: { option: unknown }, i = 0): Loose => ((model.option as Loose).series as Loose[])[i];

describe("mapName", () => {
  it("names the world and each country's region map", () => {
    expect(mapName("world")).toBe("qc-world");
    expect(mapName("AU")).toBe("qc-regions-AU");
  });
});

describe("resolveMapScope", () => {
  it("uses an explicit map scope", () => {
    expect(resolveMapScope(props("filledMap", "region", [["Victoria", 1]], { style: { mapScope: "AU" } }), data).scope).toBe("AU");
    expect(resolveMapScope(props("bubbleMap", "city", [["Paris", 1]], { style: { mapScope: "FR" } }), data)).toMatchObject({ scope: "FR", country: "FR" });
  });

  it("guesses the country of a region field from its values", () => {
    const plan = resolveMapScope(props("filledMap", "region", [["Victoria", 1], ["NSW", 2], ["Queensland", 3]]), data);
    expect(plan).toMatchObject({ scope: "AU", country: "AU" });
  });

  it("draws countries, cities and lat/long on the world map by default", () => {
    expect(resolveMapScope(props("filledMap", "country", [["Australia", 1]]), data).scope).toBe("world");
    expect(resolveMapScope(props("bubbleMap", "city", [["Sydney", 1]]), data).scope).toBe("world");
    expect(resolveMapScope(props("bubbleMap", "latlong", [["-37.81, 144.96", 1]]), data).scope).toBe("world");
  });

  it("keeps a filled country map on the world map whatever the scope says", () => {
    expect(resolveMapScope(props("filledMap", "country", [["Australia", 1]], { style: { mapScope: "AU" } }), data).scope).toBe("world");
  });

  it("asks for the country when a region field's country cannot be told", () => {
    const plan = resolveMapScope(props("filledMap", "region", [["EMEA", 1], ["APAC", 2]]), data);
    expect(plan.scope).toBeNull();
    expect(plan.hint).toBe("Pick the country this field's regions are in");
    const onWorld = resolveMapScope(props("filledMap", "region", [["Victoria", 1]], { style: { mapScope: "world" } }), data);
    expect(onWorld.hint).toBe("Pick the country this field's regions are in");
  });

  it("puts a bubble map's regions at their label points on the world map, with the guessed country", () => {
    expect(resolveMapScope(props("bubbleMap", "region", [["Victoria", 1], ["Tasmania", 2]], { style: { mapScope: "world" } }), data)).toMatchObject({
      scope: "world",
      country: "AU",
    });
  });

  it("knows which semantics need the region and city data", () => {
    expect(needsGeoData(props("filledMap", "country", []))).toBe(false);
    expect(needsGeoData(props("bubbleMap", "latlong", []))).toBe(false);
    expect(needsGeoData(props("filledMap", "region", []))).toBe(true);
    expect(needsGeoData(props("bubbleMap", "city", []))).toBe(true);
    expect(needsGeoData(props("filledMap", "city", []))).toBe(false);
  });

  it("gives a filled map of cities or lat/long no map to load, only the field hint", () => {
    for (const semantic of ["city", "latlong"] as const) {
      const plan = resolveMapScope(props("filledMap", semantic, [["Sydney", 1]], { style: { mapScope: "AU" } }), data);
      expect(plan).toMatchObject({ scope: null, hint: "A filled map needs a country or region field" });
    }
  });

  it("says when a map ignores the map choice", () => {
    expect(usesWorldMapOnly("filledMap", "country")).toBe(true);
    expect(usesWorldMapOnly("filledMap", "region")).toBe(false);
    expect(usesWorldMapOnly("bubbleMap", "country")).toBe(false);
  });
});

describe("shapes", () => {
  it("drops Antarctica from the world map only", () => {
    const shapes = prepareShapes("world", world);
    expect(shapes.features.some((f) => f.properties.id === "ATA")).toBe(false);
    expect(shapes.features.length).toBe(world.features.length - 1);
    expect(prepareShapes("AU", australia)).toBe(australia);
  });

  it("measures the bounds of a region map", () => {
    const b = shapeBounds(australia)!;
    expect(b[0][0]).toBeGreaterThan(100);
    expect(b[1][0]).toBeLessThan(170);
    expect(b[0][1]).toBeLessThan(-43);
    expect(b[1][1]).toBeLessThan(-9);
  });

  it("frames a country's main land, leaving far-off islands and overseas regions out", () => {
    // Tasmania is in, Macquarie Island (-54.6°) is not.
    expect(shapeBounds(australia)![0][1]).toBeGreaterThan(-44);
    // French Guiana (-54°) is not in France's frame; Alaska is in the United States'.
    expect(shapeBounds(read<MapShapes>("regions/FR.json"))![0][0]).toBeGreaterThan(-6);
    const us = shapeBounds(read<MapShapes>("regions/US.json"))!;
    expect(us[1][1]).toBeGreaterThan(70);
    expect(us[0][1]).toBeGreaterThan(24);
  });

  it("frames a country map with its bounds and its latitude", () => {
    const bounds = shapeBounds(australia)!;
    const model = planMap(props("filledMap", "region", [["Victoria", 1]]), data, { bounds });
    const s = series(model);
    expect(s.boundingCoords).toEqual([[bounds[0][0], bounds[1][1]], [bounds[1][0], bounds[0][1]]]);
    expect(s.aspectScale).toBeCloseTo(Math.cos((((bounds[0][1] + bounds[1][1]) / 2) * Math.PI) / 180));
    expect(series(planMap(props("filledMap", "country", [["France", 1]]), data, { bounds })).boundingCoords).toBeUndefined();
  });

  it("keeps the map's shape in a narrow card instead of stretching it to fill", () => {
    // The world is about 360° by 140°: 2.57:1 before ECharts' 0.75 aspect scale.
    const extent: [[number, number], [number, number]] = [[-180, -56], [180, 84]];
    const tall = series(planMap(props("filledMap", "country", [["France", 1]], { width: 300, height: 600 }), data, { extent }));
    expect(tall.left).toBeUndefined();
    expect(tall.bottom).toBeUndefined();
    const aspect = (360 / 140) * 0.75;
    expect(tall.layoutSize).toBeCloseTo(300 - 16);
    expect(tall.layoutCenter[0]).toBeCloseTo(150);
    expect(tall.layoutSize / aspect).toBeLessThan(600);
    const wide = series(planMap(props("filledMap", "country", [["France", 1]], { width: 1200, height: 200 }), data, { extent }));
    const boxHeight = 200 - 8 - 30;
    expect(wide.layoutSize / aspect).toBeCloseTo(boxHeight);
  });
});

describe("planMap: filled map", () => {
  it("colours each matched country by its metric through a continuous visual map", () => {
    const model = planMap(props("filledMap", "country", [["Australia", 120], ["USA", 300], ["France", 40]]), data);
    expect(model.scope).toBe("world");
    const s = series(model);
    expect(s.type).toBe("map");
    expect(s.map).toBe("qc-world");
    expect(s.roam).toBe(false);
    expect(s.nameProperty).toBe("id");
    expect(s.data.map((d: Loose) => [d.name, d.value])).toEqual([["AUS", 120], ["USA", 300], ["FRA", 40]]);
    const vm = (model.option as Loose).visualMap;
    expect(vm).toMatchObject({ type: "continuous", min: 40, max: 300, seriesIndex: 0 });
    expect(vm.inRange.color[1]).toBe(theme.accent);
    expect(vm.inRange.color[0]).not.toBe(theme.accent);
    expect(s.itemStyle.areaColor).toBeTruthy();
    expect(model.note).toBeNull();
  });

  it("places Australian states on the Australia map", () => {
    const model = planMap(props("filledMap", "region", [["Victoria", 10], ["NSW", 20], ["AU-QLD", 5], ["Gondor", 1]]), data);
    expect(model.scope).toBe("AU");
    const s = series(model);
    expect(s.map).toBe("qc-regions-AU");
    expect(s.data.map((d: Loose) => d.name)).toEqual(["AU-VIC", "AU-NSW", "AU-QLD"]);
    expect(model.note).toBe("1 location not on the map: Gondor");
  });

  it("sums several values naming the same country for a sum, and keeps the first otherwise", () => {
    const summed = planMap(props("filledMap", "country", [["Australia", 100], ["AU", 20]]), data);
    expect(series(summed).data).toHaveLength(1);
    expect(series(summed).data[0].value).toBe(120);
    const averaged = planMap(props("filledMap", "country", [["Australia", 100], ["AU", 20]], { metrics: [{ fieldId: "revenue", agg: "avg" }] }), data);
    expect(series(averaged).data[0].value).toBe(100);
  });

  it("reports unplaced values in a note", () => {
    const model = planMap(props("filledMap", "country", [["Australia", 1], ["Atlantis", 2], ["Narnia", 3], ["Oz", 4], [null, 5]]), data);
    expect(model.note).toBe("3 locations not on the map: Atlantis, Narnia, Oz");
    expect(model.unplaced).toEqual(["Atlantis", "Narnia", "Oz"]);
    const many = planMap(props("filledMap", "country", [["Atlantis of the deep sea", 1], ["Narnia beyond the wardrobe", 2], ["Lilliput", 3], ["Laputa", 4]]), data);
    expect(many.note).toBe("4 locations not on the map");
  });

  it("maps a clicked area back to its first raw value, or the selected one", () => {
    const model = planMap(props("filledMap", "country", [["Australia", 100], ["AU", 20], ["France", 3]]), data);
    const items = series(model).data;
    expect(model.hitTest!({ dataIndex: 0, seriesIndex: 0, data: items[0] })).toEqual({ category: "Australia" });
    expect(model.hitTest!({ dataIndex: 1, seriesIndex: 0, data: items[1] })).toEqual({ category: "France" });
    // An area with no data (ECharts appends it with no item of ours) is not a data element.
    expect(model.hitTest!({ dataIndex: 7, seriesIndex: 0, data: { name: "BRA" } })).toBeNull();
    expect(model.hitTest!({ dataIndex: 7, seriesIndex: 0 })).toBeNull();
    const selected = planMap(props("filledMap", "country", [["Australia", 100], ["AU", 20]], { selected: ["AU"] }), data);
    expect(selected.hitTest!({ dataIndex: 0, seriesIndex: 0, data: series(selected).data[0] })).toEqual({ category: "AU" });
  });

  it("dims areas outside the selection", () => {
    const model = planMap(props("filledMap", "country", [["Australia", 100], ["France", 3]], { selected: ["France"] }), data);
    const [au, fr] = series(model).data;
    expect(au.itemStyle.opacity).toBe(DIMMED_OPACITY);
    expect(fr.itemStyle?.opacity ?? 1).toBe(1);
  });

  it("formats the metric in the tooltip with its format", () => {
    const model = planMap(props("filledMap", "country", [["Australia", 1234.5]]), data);
    const tip = (model.option as Loose).tooltip.formatter({ data: series(model).data[0], color: "#123456" });
    expect(tip).toContain("Australia");
    expect(tip).toContain("$1,234.50");
    expect(tip).toContain("Revenue");
  });

  it("shows the country hint for a region field with no country", () => {
    const model = planMap(props("filledMap", "region", [["EMEA", 1], ["APAC", 2]]), data);
    expect(model.empty).toBe(true);
    expect(model.hint).toBe("Pick the country this field's regions are in");
  });

  it("shows no data, not the country hint, when a filter leaves an automatic region map with no rows", () => {
    const model = planMap(props("filledMap", "region", []), data);
    expect(model.empty).toBe(true);
    expect(model.hint).toBeUndefined();
    expect(planMap(props("bubbleMap", "region", [], { style: { mapScope: "world" } }), data).hint).toBeUndefined();
  });

  it("treats a lat/long made of blanks (', ' from empty coordinates) as blank, not as a place it cannot find", () => {
    const model = planMap(props("bubbleMap", "latlong", [["-37.81, 144.96", 1], [", ", 2]]), data);
    expect(model.unplaced).toEqual([]);
  });

  it("is empty with no rows, and asks for a country or region field for other location types", () => {
    expect(planMap(props("filledMap", "country", []), data).empty).toBe(true);
    const city = planMap(props("filledMap", "city", [["Paris", 1]]), data);
    expect(city.empty).toBe(true);
    expect(city.hint).toBe("A filled map needs a country or region field");
  });
});

describe("planMap: bubble map", () => {
  it("draws cities as bubbles on neutral land, sized on a square-root scale", () => {
    const model = planMap(props("bubbleMap", "city", [["Sydney", 400], ["Melbourne", 100], ["Perth", 25], ["Atlantis", 9]]), data);
    const opt = model.option as Loose;
    expect(opt.geo).toMatchObject({ map: "qc-world", roam: false, silent: true });
    const s = series(model);
    expect(s.type).toBe("scatter");
    expect(s.coordinateSystem).toBe("geo");
    const [min, max] = bubbleSizeRange(480, 300);
    const byName = Object.fromEntries(s.data.map((d: Loose) => [d.name, d]));
    expect(byName.Sydney.symbolSize).toBeCloseTo(max);
    expect(byName.Melbourne.symbolSize).toBeCloseTo(max / 2);
    expect(byName.Perth.symbolSize).toBeCloseTo(Math.max(min, max / 4));
    expect(byName.Sydney.value.slice(0, 2)).toEqual([151.18, -33.92]);
    // Big bubbles first, so small ones are drawn on top.
    expect(s.data.map((d: Loose) => d.name)).toEqual(["Sydney", "Melbourne", "Perth"]);
    expect(s.itemStyle.color).toBe(theme.accent);
    expect(opt.visualMap).toBeUndefined();
    expect(model.note).toBe("1 location not on the map: Atlantis");
  });

  it("scales bubble sizes with the card", () => {
    const [smallMin, smallMax] = bubbleSizeRange(240, 160);
    const [bigMin, bigMax] = bubbleSizeRange(1000, 700);
    expect(smallMax).toBeLessThan(bigMax);
    expect(smallMin).toBeLessThanOrEqual(bigMin);
    expect(smallMin).toBeGreaterThanOrEqual(4);
  });

  it("places lat/long values and colours bubbles by a second metric", () => {
    const model = planMap(
      props("bubbleMap", "latlong", [["-37.81, 144.96", 10, 0.2], ["51.5 -0.12", 5, 0.4], ["91, 10", 1, 0.1]], {
        metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "margin", agg: "avg" }],
      }),
      data,
    );
    const s = series(model);
    expect(s.data.map((d: Loose) => d.value)).toEqual([[144.96, -37.81, 10, 0.2], [-0.12, 51.5, 5, 0.4]]);
    const vm = (model.option as Loose).visualMap;
    expect(vm).toMatchObject({ type: "continuous", dimension: 3, min: 0.2, max: 0.4, seriesIndex: 0 });
    expect(vm.inRange.color[1]).toBe(theme.accent);
    expect(model.note).toBe("1 location not on the map: 91, 10");
    const tip = (model.option as Loose).tooltip.formatter({ data: s.data[0], color: "#123456" });
    expect(tip).toContain("$10.00");
    expect(tip).toContain("20%");
  });

  it("puts countries at their label points", () => {
    const model = planMap(props("bubbleMap", "country", [["Australia", 3], ["NZ", 1]]), data);
    expect(series(model).data.map((d: Loose) => d.name)).toEqual(["Australia", "New Zealand"]);
  });

  it("counts points outside a country map as not on the map", () => {
    const p = props("bubbleMap", "latlong", [["-37.81, 144.96", 10], ["51.5, -0.12", 5]], { style: { mapScope: "AU" } });
    const model = planMap(p, data, { bounds: shapeBounds(australia) });
    expect(series(model).data).toHaveLength(1);
    expect((model.option as Loose).geo.map).toBe("qc-regions-AU");
    expect(model.note).toBe("1 location not on the map: 51.5, -0.12");
  });

  it("narrows cities by the country map", () => {
    const model = planMap(props("bubbleMap", "city", [["Melbourne", 1]], { style: { mapScope: "US" } }), data);
    expect(series(model).data[0].value[0]).toBeLessThan(-50);
  });

  it("dims bubbles outside the selection and maps a click to its raw value", () => {
    const model = planMap(props("bubbleMap", "city", [["Sydney", 4], ["Perth", 1]], { selected: ["Perth"] }), data);
    const [sydney, perth] = series(model).data;
    expect(sydney.itemStyle.opacity).toBeLessThan(perth.itemStyle?.opacity ?? 1);
    expect(model.hitTest!({ dataIndex: 0, seriesIndex: 0, data: sydney })).toEqual({ category: "Sydney" });
  });
});
