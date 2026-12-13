import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchCity } from "./cities";
import { MAP_DATA_BASE_PATH } from "./data";
import { countUnplaced, placeValue } from "./place";
import { matchCountry } from "./countries";
import { parseLatLong } from "./latlong";
import { normalizeGeoName } from "./normalize";
import { guessRegionCountry, matchRegion } from "./regions";
import type { CityRecord, GeoData, RegionRecord } from "./types";

const read = <T>(path: string): T =>
  JSON.parse(readFileSync(new URL(`../../public${MAP_DATA_BASE_PATH}/${path}`, import.meta.url), "utf8")) as T;
const regions = read<RegionRecord[]>("regions-index.json");
const cities = read<CityRecord[]>("cities.json");
const data: GeoData = { regions, cities };

describe("normalizeGeoName", () => {
  it("ignores case, accents, punctuation and a leading 'the'", () => {
    expect(normalizeGeoName("  Côte d’Ivoire ")).toBe("cote d ivoire");
    expect(normalizeGeoName("The Bahamas")).toBe("bahamas");
    expect(normalizeGeoName("Trinidad & Tobago")).toBe("trinidad and tobago");
    expect(normalizeGeoName("St. Lucia")).toBe("saint lucia");
  });
});

describe("matchCountry", () => {
  it("matches names, long names and formal names", () => {
    expect(matchCountry("Australia")?.id).toBe("AUS");
    expect(matchCountry("australia")?.id).toBe("AUS");
    expect(matchCountry("United States of America")?.id).toBe("USA");
    expect(matchCountry("Commonwealth of Australia")?.id).toBe("AUS");
    expect(matchCountry("Côte d'Ivoire")?.a2).toBe("CI");
  });

  it("matches common aliases", () => {
    expect(matchCountry("USA")?.id).toBe("USA");
    expect(matchCountry("U.S.")?.id).toBe("USA");
    expect(matchCountry("United States")?.id).toBe("USA");
    expect(matchCountry("UK")?.id).toBe("GBR");
    expect(matchCountry("England")?.id).toBe("GBR");
    expect(matchCountry("South Korea")?.a2).toBe("KR");
    expect(matchCountry("Russia")?.a2).toBe("RU");
    expect(matchCountry("Czech Republic")?.a2).toBe("CZ");
    expect(matchCountry("Holland")?.a2).toBe("NL");
    expect(matchCountry("Ivory Coast")?.a2).toBe("CI");
  });

  it("matches ISO alpha-2 and alpha-3 codes, preferring the main country over its territories", () => {
    expect(matchCountry("AU")?.id).toBe("AUS");
    expect(matchCountry("AUS")?.id).toBe("AUS");
    expect(matchCountry("nz")?.id).toBe("NZL");
    expect(matchCountry("FRA")?.id).toBe("FRA");
  });

  it("returns null for values that are not countries", () => {
    expect(matchCountry("EMEA")).toBeNull();
    expect(matchCountry("")).toBeNull();
    expect(matchCountry("Victoria")).toBeNull();
  });

  it("reports how a value matched", () => {
    expect(matchCountry("Australia")?.via).toBe("name");
    expect(matchCountry("AU")?.via).toBe("code");
    expect(matchCountry("UK")).toMatchObject({ id: "GBR", via: "code" });
    expect(matchCountry("US")).toMatchObject({ id: "USA", via: "code" });
    expect(matchCountry("U.S.A.")).toMatchObject({ id: "USA", via: "code" });
    expect(matchCountry("UAE")).toMatchObject({ id: "ARE", via: "code" });
    expect(matchCountry("United Kingdom")?.via).toBe("name");
  });
});

describe("matchRegion", () => {
  const au = regions.filter((r) => r.c === "AU");

  it("matches a region by name, ISO 3166-2 code or its code suffix within a country", () => {
    expect(matchRegion("Victoria", au)?.id).toBe("AU-VIC");
    expect(matchRegion("new south wales", au)?.id).toBe("AU-NSW");
    expect(matchRegion("AU-QLD", au)?.id).toBe("AU-QLD");
    expect(matchRegion("VIC", au)?.id).toBe("AU-VIC");
    expect(matchRegion("NSW", au)?.id).toBe("AU-NSW");
    expect(matchRegion("ACT", au)?.id).toBe("AU-ACT");
  });

  it("matches US states by postal code and alternative names", () => {
    const us = regions.filter((r) => r.c === "US");
    expect(matchRegion("CA", us)?.n).toBe("California");
    expect(matchRegion("Wash.", us)?.n).toBe("Washington");
  });

  it("merged parts answer to the main region", () => {
    expect(matchRegion("Lord Howe Island", au)?.id).toBe("AU-NSW");
  });

  it("returns null outside the country", () => {
    expect(matchRegion("California", au)).toBeNull();
  });

  it("guesses the country most of the values are regions of", () => {
    expect(guessRegionCountry(["Victoria", "NSW", "Queensland", "Tasmania"], regions)).toBe("AU");
    expect(guessRegionCountry(["California", "Texas", "NY"], regions)).toBe("US");
    expect(guessRegionCountry(["EMEA", "APAC"], regions)).toBeNull();
  });

  it("guesses quickly for a field with thousands of distinct values", () => {
    const values = Array.from({ length: 5000 }, (_, i) => (i % 3 === 0 ? `Nowhere ${i}` : ["Victoria", "NSW", "Queensland"][i % 3]!));
    const t0 = performance.now();
    guessRegionCountry(values, regions);
    countUnplaced("region", values, data);
    expect(performance.now() - t0).toBeLessThan(400);
  });
});

describe("matchCity", () => {
  it("prefers the most populous city with the name", () => {
    expect(matchCity("Melbourne", cities)?.[2]).toBe("AU");
    expect(matchCity("melbourne", cities)?.[2]).toBe("AU");
  });

  it("narrows by country when one is known or written after a comma", () => {
    expect(matchCity("Melbourne", cities, "US")?.[3]).toBe("Florida");
    expect(matchCity("Melbourne, USA", cities)?.[3]).toBe("Florida");
    expect(matchCity("Melbourne, Australia", cities)?.[2]).toBe("AU");
  });

  it("matches the ASCII spelling", () => {
    expect(matchCity("Sao Paulo", cities)?.[2]).toBe("BR");
  });

  it("returns null for unknown places", () => {
    expect(matchCity("Nowhere-on-Sea", cities)).toBeNull();
  });
});

describe("parseLatLong", () => {
  it("parses comma, space and semicolon separated pairs", () => {
    expect(parseLatLong("-37.81, 144.96")).toEqual({ lat: -37.81, lon: 144.96 });
    expect(parseLatLong("-37.81 144.96")).toEqual({ lat: -37.81, lon: 144.96 });
    expect(parseLatLong("(51.5;-0.12)")).toEqual({ lat: 51.5, lon: -0.12 });
  });

  it("rejects out-of-range and malformed values", () => {
    expect(parseLatLong("91, 10")).toBeNull();
    expect(parseLatLong("10, 181")).toBeNull();
    expect(parseLatLong("10")).toBeNull();
    expect(parseLatLong("north, south")).toBeNull();
    expect(parseLatLong("")).toBeNull();
    expect(parseLatLong("(12, 34")).toBeNull();
    expect(parseLatLong("12, 34)")).toBeNull();
  });
});

describe("placeValue", () => {
  it("places countries and regions as shapes with a label point", () => {
    expect(placeValue("country", "Australia", data)).toEqual({ id: "AUS", name: "Australia", point: [134.05, -24.13] });
    expect(placeValue("region", "VIC", data, { country: "AU" })).toMatchObject({ id: "AU-VIC", name: "Victoria" });
  });

  it("places cities and lat/long values as points", () => {
    expect(placeValue("city", "Melbourne", data)).toMatchObject({ name: "Melbourne", point: [144.97, -37.82] });
    expect(placeValue("latlong", "-37.81, 144.96", data)).toEqual({ id: null, name: "-37.81, 144.96", point: [144.96, -37.81] });
  });

  it("returns null for values it cannot place, including a region without a country", () => {
    expect(placeValue("country", "EMEA", data)).toBeNull();
    expect(placeValue("region", "Victoria", data)).toBeNull();
    expect(placeValue("latlong", "91, 0", data)).toBeNull();
  });
});

describe("countUnplaced", () => {
  it("counts values that cannot be placed, ignoring blanks, and lists a few", () => {
    expect(countUnplaced("country", ["Australia", "Atlantis", null, "", "Mordor", "NZ"], data)).toEqual({ count: 2, examples: ["Atlantis", "Mordor"] });
  });

  it("checks regions against the country most values belong to", () => {
    expect(countUnplaced("region", ["Victoria", "NSW", "Narnia"], data)).toEqual({ count: 1, examples: ["Narnia"], country: "AU" });
  });
});
