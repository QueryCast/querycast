import type { GeoSemantic } from "../document/types";
import { matchCity } from "./cities";
import { matchCountry } from "./countries";
import { parseLatLong } from "./latlong";
import { guessRegionCountry, matchRegion, regionsByCountry } from "./regions";
import type { GeoData, GeoPlace } from "./types";

export function placeValue(semantic: GeoSemantic, value: string, data: GeoData, context: { country?: string } = {}): GeoPlace | null {
  if (value.trim() === "") return null;
  switch (semantic) {
    case "country": {
      const c = matchCountry(value);
      return c ? { id: c.id, name: c.name, point: c.label } : null;
    }
    case "region": {
      const list = context.country ? regionsByCountry(data.regions).get(context.country) : undefined;
      const r = list ? matchRegion(value, list) : null;
      return r ? { id: r.id, name: r.n, point: r.l } : null;
    }
    case "city": {
      const city = matchCity(value, data.cities, context.country);
      if (!city) return null;
      const [name, , , , lon, lat] = city;
      return { id: null, name, point: [lon, lat] };
    }
    case "latlong": {
      const p = parseLatLong(value);
      return p ? { id: null, name: value.trim(), point: [p.lon, p.lat] } : null;
    }
  }
}

const EXAMPLES = 5;

export function countUnplaced(
  semantic: GeoSemantic,
  values: readonly (string | null)[],
  data: GeoData,
): { count: number; examples: string[]; country?: string } {
  const distinct = [...new Set(values.filter((v): v is string => typeof v === "string" && v.trim() !== ""))];
  const country = semantic === "region" ? (guessRegionCountry(distinct, data.regions) ?? undefined) : undefined;
  const unplaced = distinct.filter((v) => placeValue(semantic, v, data, { country }) === null);
  return { count: unplaced.length, examples: unplaced.slice(0, EXAMPLES), ...(country && { country }) };
}
