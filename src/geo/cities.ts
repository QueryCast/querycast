import { matchCountry } from "./countries";
import { normalizeGeoName } from "./normalize";
import type { CityRecord } from "./types";

const indexes = new WeakMap<readonly CityRecord[], Map<string, CityRecord[]>>();

// Relies on cities.json being sorted most-populous first so candidates[0] wins ties.
function indexOf(cities: readonly CityRecord[]): Map<string, CityRecord[]> {
  let map = indexes.get(cities);
  if (!map) {
    map = new Map();
    for (const city of cities) {
      const [cityName, asciiName] = city;
      for (const name of new Set([normalizeGeoName(cityName), asciiName ? normalizeGeoName(asciiName) : ""])) {
        if (!name) continue;
        const list = map.get(name);
        if (list) list.push(city);
        else map.set(name, [city]);
      }
    }
    indexes.set(cities, map);
  }
  return map;
}

export function matchCity(value: string, cities: readonly CityRecord[], country?: string): CityRecord | null {
  const index = indexOf(cities);
  let name = value;
  let within = country;
  const comma = value.lastIndexOf(",");
  if (comma > 0) {
    const suffix = matchCountry(value.slice(comma + 1));
    if (suffix?.a2) {
      name = value.slice(0, comma);
      within = suffix.a2;
    }
  }
  const candidates = index.get(normalizeGeoName(name));
  if (!candidates) return null;
  return (within ? candidates.find(([, , cityCountry]) => cityCountry === within) : candidates[0]) ?? null;
}
