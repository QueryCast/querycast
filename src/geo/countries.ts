import { COUNTRIES } from "./countries.generated";
import { normalizeGeoName } from "./normalize";
import type { CountryRecord } from "./types";

export { COUNTRIES, REGION_COUNTRIES } from "./countries.generated";

// UK constituent countries map to GBR because the world map has no shapes for them.
const ALIASES: Record<string, string> = {
  usa: "USA", us: "USA", "u s": "USA", "u s a": "USA", "united states": "USA", america: "USA",
  uk: "GBR", "u k": "GBR", britain: "GBR", "great britain": "GBR", england: "GBR", scotland: "GBR", wales: "GBR",
  "northern ireland": "GBR",
  "south korea": "KOR", "korea south": "KOR", "republic of korea": "KOR", korea: "KOR",
  "north korea": "PRK", "korea north": "PRK",
  russia: "RUS", "russian federation": "RUS",
  "czech republic": "CZE", czechia: "CZE",
  holland: "NLD", "the netherlands": "NLD",
  "ivory coast": "CIV",
  uae: "ARE", emirates: "ARE",
  vietnam: "VNM", "viet nam": "VNM",
  laos: "LAO", "lao pdr": "LAO",
  syria: "SYR",
  iran: "IRN",
  burma: "MMR",
  swaziland: "SWZ",
  macedonia: "MKD",
  "east timor": "TLS", "timor leste": "TLS",
  "cape verde": "CPV",
  turkiye: "TUR",
  drc: "COD", "dr congo": "COD", "congo kinshasa": "COD", "democratic republic of congo": "COD",
  "congo brazzaville": "COG", "republic of congo": "COG",
  "vatican city": "VAT", "holy see": "VAT",
  palestine: "PSX",
  "hong kong sar": "HKG",
  macao: "MAC",
  "mainland china": "CHN", prc: "CHN",
  taiwan: "TWN",
  "new zealand": "NZL", aotearoa: "NZL",
};

export type CountryMatch = CountryRecord & { via: "name" | "code" };

type Index = { byName: Map<string, CountryRecord>; byCode: Map<string, CountryRecord> };
let index: Index | null = null;

function buildIndex(): Index {
  const byId = new Map(COUNTRIES.map((c) => [c.id, c]));
  const byName = new Map<string, CountryRecord>();
  const byCode = new Map<string, CountryRecord>();
  // A territory shares its country's ISO codes (Australia's Indian Ocean Territories are AU/AUS); the country itself,
  // whose own id is its alpha-3, wins the code.
  const main = (c: CountryRecord) => c.id === c.a3;
  for (const c of COUNTRIES) {
    for (const name of c.names) {
      const key = normalizeGeoName(name);
      if (!byName.has(key) || main(c)) byName.set(key, c);
    }
    for (const code of [c.a2, c.a3]) {
      if (code && (!byCode.has(code) || main(c))) byCode.set(code, c);
    }
  }
  for (const [alias, id] of Object.entries(ALIASES)) {
    const c = byId.get(id);
    if (c && !byName.has(alias)) byName.set(alias, c);
  }
  return { byName, byCode };
}

// Any 2-3 letter match (including aliases like "UK" or "U.S.") reports via: "code" so type inference treats short codes conservatively.
export function matchCountry(value: string): CountryMatch | null {
  index ??= buildIndex();
  const key = normalizeGeoName(value);
  const abbreviation = /^[a-z]{2,3}$/.test(key.replace(/ /g, ""));
  const named = index.byName.get(key);
  if (named) return { ...named, via: abbreviation ? "code" : "name" };
  const code = value.trim().toUpperCase();
  const coded = /^[A-Z]{2,3}$/.test(code) ? index.byCode.get(code) : undefined;
  return coded ? { ...coded, via: "code" } : null;
}
