import { normalizeGeoName } from "./normalize";
import type { RegionRecord } from "./types";

const indexes = new WeakMap<readonly RegionRecord[], Map<string, RegionRecord>>();

function keysOf(r: RegionRecord): string[] {
  const keys = [r.n, ...r.a].map(normalizeGeoName);
  if (!r.id.endsWith("~")) {
    keys.push(normalizeGeoName(r.id));
    const suffix = r.id.split("-")[1];
    if (suffix) keys.push(normalizeGeoName(suffix));
  }
  if (r.p) keys.push(normalizeGeoName(r.p));
  return keys;
}

function indexOf(regions: readonly RegionRecord[]): Map<string, RegionRecord> {
  let map = indexes.get(regions);
  if (!map) {
    map = new Map();
    // Names win over codes: a region's name is never shadowed by another region's postal code.
    for (const r of regions) for (const key of [r.n, ...r.a].map(normalizeGeoName)) if (!map.has(key)) map.set(key, r);
    for (const r of regions) for (const key of keysOf(r)) if (!map.has(key)) map.set(key, r);
    indexes.set(regions, map);
  }
  return map;
}

export function matchRegion(value: string, regions: readonly RegionRecord[]): RegionRecord | null {
  return indexOf(regions).get(normalizeGeoName(value)) ?? null;
}

const byCountryCache = new WeakMap<readonly RegionRecord[], Map<string, RegionRecord[]>>();

export function regionsByCountry(regions: readonly RegionRecord[]): Map<string, RegionRecord[]> {
  let map = byCountryCache.get(regions);
  if (!map) {
    map = new Map();
    for (const r of regions) {
      const list = map.get(r.c);
      if (list) list.push(r);
      else map.set(r.c, [r]);
    }
    byCountryCache.set(regions, map);
  }
  return map;
}

export function guessRegionCountry(values: readonly (string | null)[], regions: readonly RegionRecord[]): string | null {
  const distinct = [...new Set(values.filter((v): v is string => typeof v === "string" && v.trim() !== ""))];
  if (distinct.length === 0) return null;
  const index = countriesByKey(regions);
  const hits = new Map<string, number>();
  for (const v of distinct) {
    for (const country of index.get(normalizeGeoName(v)) ?? []) hits.set(country, (hits.get(country) ?? 0) + 1);
  }
  let best: { country: string; hits: number } | null = null;
  for (const [country, n] of hits) if (!best || n > best.hits || (n === best.hits && country < best.country)) best = { country, hits: n };
  return best && best.hits * 2 > distinct.length ? best.country : null;
}

const countryKeyCache = new WeakMap<readonly RegionRecord[], Map<string, string[]>>();

function countriesByKey(regions: readonly RegionRecord[]): Map<string, string[]> {
  let map = countryKeyCache.get(regions);
  if (!map) {
    map = new Map();
    for (const r of regions) {
      for (const key of keysOf(r)) {
        const list = map.get(key);
        if (!list) map.set(key, [r.c]);
        else if (!list.includes(r.c)) list.push(r.c);
      }
    }
    countryKeyCache.set(regions, map);
  }
  return map;
}
