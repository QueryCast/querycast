import { describe, expect, it } from "vitest";
import type { Field } from "./types";
import {
  calculatedFieldFits,
  currencyCodeInput,
  isCoordinateSemantic,
  semanticOf,
  TYPE_OPTION_GROUPS,
  typeOptionOf,
  typeOptionPatch,
} from "./fieldSemantics";

const field = (p: Partial<Field>): Field => ({ id: "f", sourceName: "f", name: "F", type: "text", role: "dimension", ...p });

describe("semantic types", () => {
  it("only count when they fit the physical type", () => {
    expect(semanticOf(field({ type: "number", semantic: "currency" }))).toBe("currency");
    expect(semanticOf(field({ type: "text", semantic: "currency" }))).toBeUndefined();
    expect(semanticOf(field({ type: "text", semantic: "country" }))).toBe("country");
    expect(semanticOf(field({ type: "number", semantic: "url" }))).toBeUndefined();
    expect(semanticOf(field({ type: "date" }))).toBeUndefined();
  });

  it("show as one type option, the semantic type when it fits", () => {
    expect(typeOptionOf(field({ type: "number", semantic: "percent" }))).toBe("percent");
    expect(typeOptionOf(field({ type: "date", semantic: "percent" }))).toBe("date");
    expect(typeOptionOf(field({ type: "boolean" }))).toBe("boolean");
  });

  it("turn a picked option into the physical type and semantic type", () => {
    expect(typeOptionPatch("currency")).toEqual({ type: "number", semantic: "currency" });
    expect(typeOptionPatch("image")).toEqual({ type: "text", semantic: "image" });
    expect(typeOptionPatch("date")).toEqual({ type: "date", semantic: undefined });
  });

  it("tell coordinates apart", () => {
    expect(isCoordinateSemantic("latitude")).toBe(true);
    expect(isCoordinateSemantic("longitude")).toBe(true);
    expect(isCoordinateSemantic("latlong")).toBe(false);
    expect(isCoordinateSemantic(undefined)).toBe(false);
  });

  it("offer a calculated field only the entries of its formula's type, and no coordinates when it is aggregated", () => {
    const calc = field({ type: "number", formula: "[a] * 2" });
    expect(calculatedFieldFits("number", calc, false)).toBe(true);
    expect(calculatedFieldFits("percent", calc, true)).toBe(true);
    expect(calculatedFieldFits("latitude", calc, false)).toBe(true);
    expect(calculatedFieldFits("latitude", calc, true)).toBe(false);
    expect(calculatedFieldFits("country", calc, false)).toBe(false);
    expect(calculatedFieldFits("text", calc, false)).toBe(false);
  });

  it("store a typed currency code as upper-case letters, or nothing", () => {
    expect(currencyCodeInput("aud")).toBe("AUD");
    expect(currencyCodeInput("e-u1r")).toBe("EUR");
    expect(currencyCodeInput("")).toBeUndefined();
    expect(currencyCodeInput("12")).toBeUndefined();
  });

  it("are grouped like Data Studio's type picker, every option once", () => {
    expect(TYPE_OPTION_GROUPS.map((g) => g.label)).toEqual([null, "Number", "Geo", "Link"]);
    const values = TYPE_OPTION_GROUPS.flatMap((g) => g.options.map((o) => o.value));
    expect(new Set(values).size).toBe(values.length);
    expect(values).toEqual(["text", "number", "date", "boolean", "currency", "percent", "country", "region", "city", "latlong", "latitude", "longitude", "url", "image"]);
  });
});
