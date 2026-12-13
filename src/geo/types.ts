export type LonLat = [lon: number, lat: number];

/** `id` is Natural Earth's unique ADM0_A3; `a2`/`a3` can repeat across a country's territories. */
export type CountryRecord = {
  id: string;
  a2: string | null;
  a3: string | null;
  name: string;
  names: string[];
  label: LonLat;
};

/** Short keys match `regions-index.json`: c = country alpha-2, n = name, p = NE postal, a = alt/merged names, l = label. */
export type RegionRecord = {
  c: string;
  /** ISO 3166-2 code, or Natural Earth's "~"-suffixed placeholder when none exists. */
  id: string;
  n: string;
  p: string | null;
  a: string[];
  l: LonLat;
};

export type CityRecord = [name: string, ascii: string, country: string, region: string, lon: number, lat: number, population: number];

export type GeoData = { regions: readonly RegionRecord[]; cities: readonly CityRecord[] };

export type GeoPlace = { id: string | null; name: string; point: LonLat };
