// Usage: node scripts/sync-map-data.mjs
// Builds public/assets/maps/ and src/geo/countries.generated.ts from public-domain Natural Earth data via bunx mapshaper.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NE_VERSION = "v5.1.2";
const NE_BASE = `https://raw.githubusercontent.com/nvkelso/natural-earth-vector/${NE_VERSION}/geojson`;
const MAPSHAPER = "mapshaper@0.6.102";
/**
 * Files under /assets/ are served as immutable, so the folder is named after what decides their contents. Bump
 * DATA_REVISION (and MAP_DATA_VERSION in src/geo/data.ts) whenever the output changes for the same source version.
 */
const DATA_REVISION = 1;
const MAP_DATA_VERSION = `ne-${NE_VERSION.slice(1)}-${DATA_REVISION}`;
const OUT = `public/assets/maps/${MAP_DATA_VERSION}`;
const COUNTRIES_TS = "src/geo/countries.generated.ts";

const WORLD_SIMPLIFY = "25%";
const REGION_SIMPLIFY = "6%";
const PRECISION = "0.01";

const work = await mkdtemp(join(tmpdir(), "querycast-maps-"));

async function download(name) {
  const url = `${NE_BASE}/${name}.geojson`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const path = join(work, `${name}.geojson`);
  await writeFile(path, Buffer.from(await res.arrayBuffer()));
  return path;
}

function mapshaper(args) {
  const run = spawnSync("bunx", [MAPSHAPER, ...args], { stdio: ["ignore", "inherit", "inherit"] });
  if (run.status !== 0) throw new Error(`mapshaper failed: ${args.join(" ")}`);
}

const code = (v) => (typeof v === "string" && /^[A-Z]{2,3}$/.test(v) ? v : null);
const round = (n) => Math.round(n * 100) / 100;
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

try {
  console.log(`Natural Earth ${NE_VERSION}: downloading`);
  const admin0 = await download("ne_50m_admin_0_countries");
  const admin1 = await download("ne_10m_admin_1_states_provinces");
  const places = await download("ne_10m_populated_places_simple");

  const worldRaw = join(work, "world.json");
  mapshaper([admin0, "-simplify", WORLD_SIMPLIFY, "weighted", "keep-shapes", "-o", worldRaw, "format=geojson", `precision=${PRECISION}`]);
  const world = JSON.parse(await readFile(worldRaw, "utf8"));
  const countries = [];
  world.features = world.features.map((f) => {
    const p = f.properties;
    const a2 = code(p.ISO_A2_EH);
    const a3 = code(p.ISO_A3_EH);
    // ADM0_A3 is unique per feature; ISO codes are not (Australia's external territories also carry AU/AUS).
    const id = p.ADM0_A3;
    const country = {
      id,
      a2,
      a3,
      name: p.NAME,
      names: [...new Set([p.NAME, p.NAME_LONG, p.ADMIN, p.FORMAL_EN, p.NAME_EN, p.BRK_NAME, p.NAME_SORT].map(text).filter(Boolean))],
      label: [round(p.LABEL_X), round(p.LABEL_Y)],
    };
    countries.push(country);
    return { type: "Feature", properties: { id, name: p.NAME }, geometry: f.geometry };
  });
  countries.sort((a, b) => a.id.localeCompare(b.id));

  const regionsRaw = join(work, "regions.json");
  mapshaper([admin1, "-simplify", REGION_SIMPLIFY, "weighted", "keep-shapes", "-o", regionsRaw, "format=geojson", `precision=${PRECISION}`]);
  const regions = JSON.parse(await readFile(regionsRaw, "utf8"));
  // Several features can share an ISO 3166-2 code (Lord Howe Island is AU-NSW). They become one region: the largest part
  // names it and places its label, the others' names become aliases, and the geometries merge into one MultiPolygon.
  const polygonsOf = (g) => (g?.type === "Polygon" ? [g.coordinates] : g?.type === "MultiPolygon" ? g.coordinates : []);
  const bboxArea = (polys) => {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const poly of polys) for (const [x, y] of poly[0] ?? []) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
    return x1 > x0 ? (x1 - x0) * (y1 - y0) : 0;
  };
  const merged = new Map();
  for (const f of regions.features) {
    const p = f.properties;
    const country = code(p.iso_a2);
    const name = text(p.name);
    if (!country || !name) continue;
    const id = text(p.iso_3166_2) ?? `${country}-${name}`;
    const alt = text(p.name_alt)?.split("|").map((s) => s.trim()).filter(Boolean) ?? [];
    const polys = polygonsOf(f.geometry);
    const part = { country, id, name, postal: text(p.postal), alt, label: [round(p.longitude), round(p.latitude)], polys, area: bboxArea(polys) };
    const key = `${country}|${id}`;
    const prev = merged.get(key);
    if (!prev) merged.set(key, part);
    else {
      const [main, other] = part.area > prev.area ? [part, prev] : [prev, part];
      merged.set(key, { ...main, alt: [...new Set([...main.alt, other.name, ...other.alt])], polys: [...prev.polys, ...part.polys], area: main.area });
    }
  }
  const byCountry = new Map();
  const regionIndex = [];
  for (const r of merged.values()) {
    regionIndex.push({ c: r.country, id: r.id, n: r.name, p: r.postal, a: r.alt, l: r.label });
    if (!byCountry.has(r.country)) byCountry.set(r.country, []);
    byCountry.get(r.country).push({ type: "Feature", properties: { id: r.id, name: r.name }, geometry: { type: "MultiPolygon", coordinates: r.polys } });
  }

  const placesJson = JSON.parse(await readFile(places, "utf8"));
  const cities = placesJson.features
    .map((f) => f.properties)
    .filter((p) => code(p.iso_a2) && text(p.name))
    .sort((a, b) => (b.pop_max ?? 0) - (a.pop_max ?? 0))
    .map((p) => [p.name, p.nameascii && p.nameascii !== p.name ? p.nameascii : "", p.iso_a2, text(p.adm1name) ?? "", round(p.longitude), round(p.latitude), p.pop_max ?? 0]);

  await rm("public/assets/maps", { recursive: true, force: true });
  await mkdir(join(OUT, "regions"), { recursive: true });
  const files = {};
  const write = async (rel, value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    await writeFile(join(OUT, rel), bytes);
    files[rel] = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  };
  await write("world.json", world);
  await write("regions-index.json", regionIndex);
  await write("cities.json", cities);
  for (const [country, features] of [...byCountry].sort(([a], [b]) => a.localeCompare(b))) {
    await write(`regions/${country}.json`, { type: "FeatureCollection", features });
  }
  await writeFile(
    join(OUT, "manifest.json"),
    `${JSON.stringify(
      {
        source: "Natural Earth (public domain), https://www.naturalearthdata.com",
        version: NE_VERSION,
        layers: {
          "world.json": `ne_50m_admin_0_countries, simplified ${WORLD_SIMPLIFY}`,
          "regions/*.json": `ne_10m_admin_1_states_provinces, simplified ${REGION_SIMPLIFY}`,
          "regions-index.json": "ne_10m_admin_1_states_provinces attributes",
          "cities.json": "ne_10m_populated_places_simple",
        },
        precision: PRECISION,
        tool: MAPSHAPER,
        files,
      },
      null,
      2,
    )}\n`,
  );

  const regionCountries = [...byCountry.keys()].sort();
  await writeFile(
    COUNTRIES_TS,
    `// Generated by scripts/sync-map-data.mjs from Natural Earth ${NE_VERSION} (public domain). Do not edit by hand.\n` +
      `import type { CountryRecord } from "./types";\n\n` +
      `export const COUNTRIES: readonly CountryRecord[] = ${JSON.stringify(countries)};\n\n` +
      `/** Countries with a regions file (\`public/assets/maps/regions/<a2>.json\`). */\n` +
      `export const REGION_COUNTRIES: readonly string[] = ${JSON.stringify(regionCountries)};\n`,
  );
  console.log(`Wrote ${Object.keys(files).length} files to ${OUT} and ${COUNTRIES_TS} (${countries.length} countries, ${regionIndex.length} regions, ${cities.length} cities)`);
} finally {
  await rm(work, { recursive: true, force: true });
}
