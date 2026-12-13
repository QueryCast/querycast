import { beforeEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../document/factory";
import { useDocumentStore } from "../../document/store";
import type { DataSource, DataWidget, Field } from "../../document/types";
import { parseLatLong } from "../../geo/latlong";
import { compileFormula } from "../../query/formula";
import { withCatalog } from "../../test/duckdbNode";
import { buildLatLongField, createLatLongField, latLongPair, offersLatLongSetup } from "./GeoLocationHelper";

const lat: Field = { id: "lat", sourceName: "Latitude", name: "Latitude", type: "number", role: "dimension", semantic: "latitude" };
const lng: Field = { id: "lng", sourceName: "Longitude", name: "Longitude", type: "number", role: "dimension", semantic: "longitude" };
const revenue: Field = { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" };
const source: DataSource = { id: "csv", kind: "csv", name: "Stores", fileName: "stores.csv", fields: [lat, lng, revenue] };
const map: DataWidget = {
  id: "map",
  type: "bubbleMap",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 12, h: 10 },
  query: { dimensions: [{ fieldId: "lat" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
  style: {},
};
const doc = useDocumentStore.getState;

describe("latLongPair", () => {
  it("finds latitude and longitude fields when there is no Lat/long field", () => {
    expect(latLongPair(source.fields)).toEqual({ lat, lng });
    expect(latLongPair([lat, revenue])).toBeNull();
    expect(latLongPair([...source.fields, { ...revenue, id: "loc", type: "text", semantic: "latlong" }])).toBeNull();
  });

  it("goes by semantic types that fit the physical type", () => {
    expect(latLongPair([{ ...lat, type: "text" }, lng])).toBeNull();
  });
});

describe("offersLatLongSetup", () => {
  it("offers the canvas button on a bubble map whose location is missing or not a geo field", () => {
    expect(offersLatLongSetup(map, source.fields)).toBe(true);
    expect(offersLatLongSetup({ ...map, query: { ...map.query, dimensions: [] } }, source.fields)).toBe(true);
  });

  it("not once the location is a geo field, without a latitude and longitude pair, or on other charts", () => {
    const country: Field = { id: "country", sourceName: "Country", name: "Country", type: "text", role: "dimension", semantic: "country" };
    expect(offersLatLongSetup({ ...map, query: { ...map.query, dimensions: [{ fieldId: "country" }] } }, [...source.fields, country])).toBe(false);
    expect(offersLatLongSetup(map, [lat, revenue])).toBe(false);
    expect(offersLatLongSetup({ ...map, type: "filledMap" }, source.fields)).toBe(false);
  });
});

describe("buildLatLongField", () => {
  it("joins the two fields into a text Lat/long dimension", () => {
    const field = buildLatLongField(source.fields, lat, lng);
    expect(field).toMatchObject({ id: "lat_long", name: "Lat/long", type: "text", role: "dimension", semantic: "latlong", sourceName: "" });
    expect(field.formula).toBe('concat(text([lat]), ", ", text([lng]))');
    expect(compileFormula(field.formula!, [...source.fields, field], { fieldId: field.id }).type).toBe("text");
  });

  it("produces values the map places (real DuckDB)", async () => {
    const field = buildLatLongField(source.fields, lat, lng);
    const { sql } = compileFormula(field.formula!, source.fields, { fieldId: field.id });
    const read = await withCatalog((e) => e.query(`SELECT ${sql} AS v FROM (SELECT -37.81::DOUBLE AS lat, 144.96::DOUBLE AS lng UNION ALL SELECT 51.5, -0.1)`));
    const values = read.rows.map((r) => String(r[0]));
    expect(values).toEqual(["-37.81, 144.96", "51.5, -0.1"]);
    expect(values.map(parseLatLong)).toEqual([{ lat: -37.81, lon: 144.96 }, { lat: 51.5, lon: -0.1 }]);
  });

  it("does not reuse a taken name or id", () => {
    const taken: Field = { ...revenue, id: "lat_long", name: "Lat/long" };
    const field = buildLatLongField([...source.fields, taken], lat, lng);
    expect(field.name).toBe("Lat/long 2");
    expect(field.id).toBe("lat_long_2");
  });
});

describe("createLatLongField", () => {
  beforeEach(() => {
    const report = createEmptyReport();
    report.dataSources.push(source);
    report.pages[0]!.widgets = [map];
    doc().loadReport(report);
  });

  it("adds the field and makes it the map's location in one undo step", () => {
    const field = createLatLongField(source.id, map.id)!;
    expect(field.semantic).toBe("latlong");
    const ds = doc().report.dataSources[0]!;
    expect(ds.fields.map((f) => f.id)).toEqual(["lat", "lng", "revenue", "lat_long"]);
    const widget = doc().report.pages[0]!.widgets[0] as DataWidget;
    expect(widget.query.dimensions).toEqual([{ fieldId: "lat_long" }]);
    expect(latLongPair(ds.fields)).toBeNull();

    expect(doc().history.past).toHaveLength(1);
    doc().undo();
    expect(doc().report.dataSources[0]!.fields).toHaveLength(3);
    expect((doc().report.pages[0]!.widgets[0] as DataWidget).query.dimensions).toEqual([{ fieldId: "lat" }]);
    expect(doc().canUndo).toBe(false);
  });

  it("does nothing once a Lat/long field exists", () => {
    createLatLongField(source.id, map.id);
    expect(createLatLongField(source.id, map.id)).toBeNull();
    expect(doc().history.past).toHaveLength(1);
  });
});
