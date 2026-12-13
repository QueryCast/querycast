import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MAP_DATA_BASE_PATH } from "./data";
import { COUNTRIES, REGION_COUNTRIES } from "./countries";

const dir = new URL(`../../public${MAP_DATA_BASE_PATH}/`, import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", dir), "utf8")) as {
  source: string;
  files: Record<string, { bytes: number; sha256: string }>;
};

it("the bundled map files match their manifest (a hand edit or a partial sync fails here)", () => {
  expect(manifest.source).toContain("Natural Earth");
  for (const [path, { bytes, sha256 }] of Object.entries(manifest.files)) {
    const data = readFileSync(new URL(path, dir));
    expect(data.length, path).toBe(bytes);
    expect(createHash("sha256").update(data).digest("hex"), path).toBe(sha256);
  }
});

it("has a regions file for every country the generated list says has one", () => {
  expect(REGION_COUNTRIES.length).toBeGreaterThan(200);
  for (const country of REGION_COUNTRIES) expect(manifest.files[`regions/${country}.json`], country).toBeDefined();
});

it("keys world features by a unique id", () => {
  expect(new Set(COUNTRIES.map((c) => c.id)).size).toBe(COUNTRIES.length);
});
