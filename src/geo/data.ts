import type { CityRecord, GeoData, RegionRecord } from "./types";

/** Named after the data's source and revision, because /assets/ is cached as immutable (see scripts/sync-map-data.mjs). */
export const MAP_DATA_VERSION = "ne-5.1.2-1";
export const MAP_DATA_BASE_PATH = `/assets/maps/${MAP_DATA_VERSION}`;

export type MapShapes = { type: "FeatureCollection"; features: { type: "Feature"; properties: { id: string; name: string }; geometry: unknown }[] };

const cache = new Map<string, Promise<unknown>>();

function load<T>(path: string): Promise<T> {
  let pending = cache.get(path) as Promise<T> | undefined;
  if (!pending) {
    pending = fetch(`${MAP_DATA_BASE_PATH}/${path}`).then(async (res) => {
      if (!res.ok) throw new Error(`Map data ${path}: HTTP ${res.status}`);
      return (await res.json()) as T;
    });
    pending.catch(() => cache.delete(path));
    cache.set(path, pending);
  }
  return pending;
}

export const loadRegionIndex = (): Promise<RegionRecord[]> => load<RegionRecord[]>("regions-index.json");

export async function loadGeoData(): Promise<GeoData> {
  const [regions, cities] = await Promise.all([loadRegionIndex(), load<CityRecord[]>("cities.json")]);
  return { regions, cities };
}

export const loadWorldShapes = (): Promise<MapShapes> => load<MapShapes>("world.json");

export function loadRegionShapes(country: string): Promise<MapShapes> {
  if (!/^[A-Z]{2}$/.test(country)) return Promise.reject(new Error(`Not a country code: ${country}`));
  return load<MapShapes>(`regions/${country}.json`);
}
