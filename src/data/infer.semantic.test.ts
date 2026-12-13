import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import { MAP_DATA_BASE_PATH } from "../geo/data";
import type { RegionRecord } from "../geo/types";
import {
  detectCurrencyCode,
  fieldDefaultsForType,
  fieldDefaultsForTypeOption,
  inferField,
  inferFields,
  mergeInferredFields,
  needsRegionIndex,
  schemaSignature,
} from "./infer";

describe("currency inference", () => {
  it("reads the code from an unambiguous symbol or code", () => {
    expect(detectCurrencyCode(["€1.234,56", "€12,00"])).toBe("EUR");
    expect(detectCurrencyCode(["£10", "£2,000.50"])).toBe("GBP");
    expect(detectCurrencyCode(["A$1,234.56", "A$12"])).toBe("AUD");
    expect(detectCurrencyCode(["AU$5", "AU$7"])).toBe("AUD");
    expect(detectCurrencyCode(["NZ$5", "NZ$7.25"])).toBe("NZD");
    expect(detectCurrencyCode(["1,234.56 AUD", "12.00 AUD"])).toBe("AUD");
    expect(detectCurrencyCode(["USD 12", "USD 40"])).toBe("USD");
  });

  it("treats a bare dollar sign as USD, and accounting negatives as currency", () => {
    expect(detectCurrencyCode(["$1,234.56", "($12.00)", "-$3"])).toBe("USD");
  });

  it("needs most values to carry the same marker", () => {
    expect(detectCurrencyCode(["1,234.56", "12.00", "$3"])).toBeNull();
    expect(detectCurrencyCode(["€12", "£14"])).toBeNull();
    expect(detectCurrencyCode(["12", "40"])).toBeNull();
    expect(detectCurrencyCode([])).toBeNull();
  });

  it("infers a currency field, parsed as a number, with its code", () => {
    const f = inferField("Revenue", ["$1,234.56", "$12.00", "", "($5.00)"]);
    expect(f).toMatchObject({ type: "number", semantic: "currency", currency: "USD", role: "metric" });
  });

  it("infers dollar prefixes such as A$ as numbers", () => {
    expect(inferField("Revenue", ["A$1,234.56", "A$12"])).toMatchObject({ type: "number", semantic: "currency", currency: "AUD" });
  });
});

describe("percent inference", () => {
  it("infers a percent field when the values end in %", () => {
    expect(inferField("Margin", ["12.5%", "0.00%", "100%"])).toMatchObject({ type: "number", semantic: "percent", role: "metric" });
  });

  it("leaves a column without percent signs alone", () => {
    expect(inferField("Margin", ["12.5", "3"]).semantic).toBeUndefined();
  });
});

describe("text semantic inference", () => {
  it("infers URL and image fields", () => {
    expect(inferField("Link", ["https://example.com/a", "http://example.org", ""])).toMatchObject({ type: "text", semantic: "url" });
    expect(inferField("Photo", ["https://cdn.example.com/a.png", "https://cdn.example.com/b.JPG?w=200"])).toMatchObject({ type: "text", semantic: "image" });
  });

  it("infers countries by value, whatever the header", () => {
    expect(inferField("Market", ["Australia", "New Zealand", "United States", "UK", "Japan"]).semantic).toBe("country");
  });

  it("infers country codes only under a country header", () => {
    expect(inferField("Status", ["CA", "US", "IN"]).semantic).toBeUndefined();
    expect(inferField("Country code", ["AU", "NZ", "US"]).semantic).toBe("country");
  });

  it("treats abbreviations such as US and UK as codes, like every other two- or three-letter code", () => {
    expect(inferField("Market", ["AU", "DE", "FR", "JP", "GB"]).semantic).toBeUndefined();
    expect(inferField("Market", ["US", "UK"]).semantic).toBeUndefined();
    expect(inferField("Market", ["USA", "UAE", "U.S."]).semantic).toBeUndefined();
    expect(inferField("Country", ["US", "UK"]).semantic).toBe("country");
    expect(inferField("Nation", ["AU", "DE", "FR", "JP", "GB"]).semantic).toBe("country");
    // Names carry a column whatever the header; one abbreviation among them does not stop it.
    expect(inferField("Market", ["Australia", "USA", "Japan", "Germany", "France"]).semantic).toBe("country");
  });

  it("does not call a column of mostly non-countries a country field", () => {
    expect(inferField("Region", ["EMEA", "APAC", "Australia"]).semantic).toBeUndefined();
  });

  it("infers lat/long pairs", () => {
    expect(inferField("Location", ["-37.81, 144.96", "-33.87, 151.21"]).semantic).toBe("latlong");
    expect(inferField("Store", ["-37.81, 144.96", "-33.87 151.21"]).semantic).toBe("latlong");
  });

  it("does not take pairs of whole numbers or decimal-comma prices for coordinates", () => {
    expect(inferField("Price", ["12,50", "3,25", "7,80", "4,10", "TBD"]).semantic).toBeUndefined();
    expect(inferField("Age band", ["18, 24", "25, 34", "35, 44"]).semantic).toBeUndefined();
    expect(inferField("Period", ["01 24", "02 24", "03 24"]).semantic).toBeUndefined();
    // Under a location header, whole-number pairs are accepted.
    expect(inferField("Coordinates", ["-37, 144", "51, 0"]).semantic).toBe("latlong");
  });

  it("lets a State or City header win over country names among the values", () => {
    expect(inferField("State", ["Georgia"]).semantic).toBe("region");
    expect(inferField("City", ["Singapore"]).semantic).toBe("city");
  });

  it("infers state and city fields by header only", () => {
    expect(inferField("State", ["Victoria", "NSW"]).semantic).toBe("region");
    expect(inferField("Province", ["Ontario"]).semantic).toBe("region");
    expect(inferField("City", ["Melbourne"]).semantic).toBe("city");
    expect(inferField("Sales region", ["EMEA"]).semantic).toBeUndefined();
  });
});

describe("a Region header", () => {
  const regions = JSON.parse(
    readFileSync(new URL(`../../public${MAP_DATA_BASE_PATH}/regions-index.json`, import.meta.url), "utf8"),
  ) as RegionRecord[];
  const infer = (header: string, values: string[]) => inferFields([header], [values], new Set(), { regions })[0]!.semantic;

  it("infers a geo region when most values are one country's states or provinces", () => {
    expect(infer("Region", ["Victoria", "NSW", "Queensland", "Tasmania"])).toBe("region");
    expect(infer("Region name", ["California", "Texas", "New York", "Ohio", "Nowhere"])).toBe("region");
  });

  it("leaves sales regions as text, even where a country has provinces with those names", () => {
    // Cameroon has North, South, East and West regions; Rwanda has Northern, Southern, Eastern and Western provinces.
    expect(infer("Region", ["North", "South", "East", "West"])).toBeUndefined();
    expect(infer("Region", ["Northern", "Southern", "Eastern", "Western", "Central"])).toBeUndefined();
    expect(infer("Region", ["North East", "South-West", "Midwest"])).toBeUndefined();
    expect(infer("Region", ["EMEA", "APAC", "Americas"])).toBeUndefined();
    // Compass names do not count as evidence either way: one real state among them is not a majority.
    expect(infer("Region", ["North", "South", "East", "Victoria"])).toBeUndefined();
  });

  it("stays text without the gazetteer", () => {
    expect(inferField("Region", ["Victoria", "NSW", "Queensland"]).semantic).toBeUndefined();
  });

  it("is the only header that needs the gazetteer", () => {
    expect(needsRegionIndex(["Order", "Region", "Sales"])).toBe(true);
    expect(needsRegionIndex(["region_name"])).toBe(true);
    expect(needsRegionIndex(["State", "City", "Sales region"])).toBe(false);
  });
});

describe("latitude and longitude inference", () => {
  it("infers them by header and range, as dimensions", () => {
    expect(inferField("Latitude", ["-37.81", "51.5"])).toMatchObject({ type: "number", semantic: "latitude", role: "dimension" });
    expect(inferField("lng", ["144.96", "-0.12"])).toMatchObject({ type: "number", semantic: "longitude", role: "dimension" });
    expect(inferField("lat", ["123", "5"]).semantic).toBeUndefined();
  });

  it("reads decimal-comma coordinates", () => {
    expect(inferField("Latitude", ["-37,81", "51,5"])).toMatchObject({ semantic: "latitude", decimalSeparator: ",", role: "dimension" });
  });

  it("gives them no default aggregation", () => {
    expect(inferField("Latitude", ["-37.81"]).defaultAgg).toBeUndefined();
  });
});

describe("switching type clears the semantic type", () => {
  it("fieldDefaultsForType resets the semantic type", () => {
    const patch = fieldDefaultsForType("text", "Revenue", []);
    expect("semantic" in patch && patch.semantic === undefined).toBe(true);
  });
});

describe("picking a type option", () => {
  const text: Field = { id: "p", sourceName: "Price", name: "Price", type: "text", role: "dimension" };
  const number: Field = { id: "p", sourceName: "Price", name: "Price", type: "number", role: "metric", defaultAgg: "sum", decimalSeparator: "." };

  it("switches the physical type and sets the semantic type, reading the currency code from the values", () => {
    expect(fieldDefaultsForTypeOption("currency", text, ["€12", "€3,50"])).toMatchObject({ type: "number", semantic: "currency", currency: "EUR", decimalSeparator: "," });
  });

  it("keeps the physical type's settings when only the semantic type changes", () => {
    expect(fieldDefaultsForTypeOption("percent", number, [])).toEqual({ semantic: "percent" });
    expect(fieldDefaultsForTypeOption("number", { ...number, semantic: "percent" }, [])).toEqual({ semantic: undefined });
  });

  it("keeps a currency code the field already has", () => {
    expect(fieldDefaultsForTypeOption("currency", { ...number, currency: "AUD" }, ["$1"]).currency).toBeUndefined();
  });

  it("makes latitude and longitude dimensions with no default aggregation", () => {
    expect(fieldDefaultsForTypeOption("latitude", number, [])).toEqual({ semantic: "latitude", role: "dimension", defaultAgg: undefined });
  });

  it("does not change a calculated field's physical type", () => {
    const calc: Field = { ...number, formula: "[a] * 2" };
    expect(fieldDefaultsForTypeOption("country", calc, [])).toEqual({});
    expect(fieldDefaultsForTypeOption("currency", calc, [])).toEqual({ semantic: "currency" });
  });

  it("never makes an aggregated calculated field a coordinate (it must stay a metric)", () => {
    const ratio: Field = { ...number, formula: "sum([a]) / sum([b])" };
    expect(fieldDefaultsForTypeOption("latitude", ratio, [], { aggregated: true })).toEqual({});
    expect(fieldDefaultsForTypeOption("percent", ratio, [], { aggregated: true })).toEqual({ semantic: "percent" });
  });
});

describe("refresh keeps the author's semantic settings", () => {
  const base: Field = { id: "rev", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" };

  it("keeps a description, and takes the newly inferred semantic type", () => {
    const merged = mergeInferredFields([{ ...base, description: "Net of GST" }], [{ ...base, semantic: "currency", currency: "USD" }]);
    expect(merged[0]).toMatchObject({ description: "Net of GST", semantic: "currency", currency: "USD" });
  });

  it("keeps a currency code the author changed", () => {
    const merged = mergeInferredFields([{ ...base, semantic: "currency", currency: "AUD" }], [{ ...base, semantic: "currency", currency: "USD" }]);
    expect(merged[0]!.currency).toBe("AUD");
  });

  it("makes a field that newly becomes a latitude or longitude a dimension, as a new source would have it", () => {
    // An older report: Latitude was a summed metric.
    const old: Field = { id: "lat", sourceName: "Latitude", name: "Latitude", type: "number", role: "metric", defaultAgg: "sum" };
    const merged = mergeInferredFields([old], [inferField("Latitude", ["-37.81", "51.5"])]);
    expect(merged[0]).toMatchObject({ semantic: "latitude", role: "dimension" });
    expect(merged[0]!.defaultAgg).toBeUndefined();
  });

  it("keeps the role the author chose for a field that was already a coordinate", () => {
    const old: Field = { id: "lat", sourceName: "Latitude", name: "Latitude", type: "number", role: "metric", semantic: "latitude", defaultAgg: "avg" };
    const merged = mergeInferredFields([old], [inferField("Latitude", ["-37.81", "51.5"])]);
    expect(merged[0]).toMatchObject({ semantic: "latitude", role: "metric" });
  });

  it("keeps the author's role for other fields of the same type", () => {
    const old: Field = { ...base, role: "dimension" };
    expect(mergeInferredFields([old], [{ ...base, semantic: "currency", currency: "USD" }])[0]!.role).toBe("dimension");
  });
});

describe("a semantic type always fits the physical type after an edit", () => {
  const currency: Field = { id: "p", sourceName: "Price", name: "Price", type: "number", role: "metric", semantic: "currency", currency: "EUR" };

  it("clears it when a pick changes the physical type", () => {
    for (const option of ["text", "date", "boolean"] as const) {
      const patched = { ...currency, ...fieldDefaultsForTypeOption(option, currency, []) };
      expect(patched.type).toBe(option);
      expect(patched.semantic).toBeUndefined();
    }
    const country = { ...currency, ...fieldDefaultsForTypeOption("country", currency, []) };
    expect(country).toMatchObject({ type: "text", semantic: "country" });
  });

  it("takes the newly inferred one on Refresh fields when the inferred physical type changes", () => {
    const merged = mergeInferredFields([currency], [inferField("Price", ["Australia", "Japan"])]);
    expect(merged[0]).toMatchObject({ type: "text", semantic: "country" });
    const plain = mergeInferredFields([currency], [inferField("Price", ["soon", "later"])]);
    expect(plain[0]).toMatchObject({ type: "text" });
    expect(plain[0]!.semantic).toBeUndefined();
  });
});

describe("schemaSignature and semantic types", () => {
  const plain: Field = { id: "m", sourceName: "Margin", name: "Margin", type: "number", role: "metric" };

  it("is unchanged by semantic types that do not change the cast", () => {
    const sig = schemaSignature([plain]);
    expect(sig).toBe('[["m","Margin","number",null,null]]');
    expect(schemaSignature([{ ...plain, semantic: "currency", currency: "AUD", description: "x" }])).toBe(sig);
    expect(schemaSignature([{ ...plain, type: "text", semantic: "country" }])).toBe('[["m","Margin","text",null,null]]');
  });

  it("changes for a percent field, whose cast divides by 100", () => {
    expect(schemaSignature([{ ...plain, semantic: "percent" }])).toBe('[["m","Margin","number",null,null,"%"]]');
  });

  it("ignores a percent semantic type on a non-number field", () => {
    expect(schemaSignature([{ ...plain, type: "text", semantic: "percent" }])).toBe('[["m","Margin","text",null,null]]');
  });
});
