import { uniqueSlug } from "../../data/infer";
import { isGeoSemantic, semanticOf } from "../../document/fieldSemantics";
import { useDocumentStore } from "../../document/store";
import type { DataSource, DataWidget, Field } from "../../document/types";
import { compileFormula } from "../../query/formula";
import { Button } from "../ui/Button";

export function latLongPair(fields: readonly Field[]): { lat: Field; lng: Field } | null {
  if (fields.some((f) => semanticOf(f) === "latlong")) return null;
  const lat = fields.find((f) => semanticOf(f) === "latitude");
  const lng = fields.find((f) => semanticOf(f) === "longitude");
  return lat && lng ? { lat, lng } : null;
}

const NAME = "Lat/long";

// Coordinates are number fields and `concat` takes text, hence `text()`. References are field ids, as stored formulas are.
export function buildLatLongField(fields: readonly Field[], lat: Field, lng: Field): Field {
  const names = new Set(fields.map((f) => f.name));
  let name = NAME;
  for (let i = 2; names.has(name); i++) name = `${NAME} ${i}`;
  const id = uniqueSlug(name, new Set(fields.map((f) => f.id)));
  const compiled = compileFormula(`concat(text([${lat.id}]), ", ", text([${lng.id}]))`, fields, { fieldId: id });
  return { id, sourceName: "", name, formula: compiled.formula, type: "text", role: "dimension", semantic: "latlong" };
}

export function createLatLongField(sourceId: string, widgetId: string): Field | null {
  let created: Field | null = null;
  useDocumentStore.getState().apply((report) => {
    const source = report.dataSources.find((d) => d.id === sourceId);
    const pair = source && latLongPair(source.fields);
    if (!source || !pair) return;
    const widget = report.pages.flatMap((p) => p.widgets).find((w) => w.id === widgetId);
    if (!widget || !("query" in widget)) return;
    const field = buildLatLongField(source.fields, pair.lat, pair.lng);
    source.fields.push(field);
    widget.query.dimensions = [{ fieldId: field.id }, ...widget.query.dimensions.slice(1)];
    created = field;
  });
  return created;
}

export function offersLatLongSetup(widget: Pick<DataWidget, "type" | "query">, fields: readonly Field[]): boolean {
  if (widget.type !== "bubbleMap" || !latLongPair(fields)) return false;
  const location = fields.find((f) => f.id === widget.query.dimensions[0]?.fieldId);
  return !location || !isGeoSemantic(semanticOf(location));
}

// Synchronous, so no spinner.
export function GeoLocationHelper({ widget, ds }: { widget: DataWidget; ds: DataSource | undefined }) {
  if (widget.type !== "bubbleMap" || !ds) return null;
  const pair = latLongPair(ds.fields);
  if (!pair) return null;
  return (
    <div className="flex flex-col items-start gap-2 border-b border-zinc-100 px-3 py-3">
      <p role="note" className="text-xs leading-snug text-zinc-500">
        {`${pair.lat.name} and ${pair.lng.name} can place bubbles once they are joined into one Lat/long field.`}
      </p>
      <Button onClick={() => createLatLongField(ds.id, widget.id)}>Create Lat/long field</Button>
    </div>
  );
}
