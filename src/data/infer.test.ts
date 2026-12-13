import { describe, expect, it } from "vitest";
import {
  detectBoolean,
  detectDate,
  detectNumber,
  fieldDefaultsForType,
  inferField,
  inferFields,
  isDateAmbiguous,
  isIdLikeName,
  mergeInferredFields,
  schemaSignature,
  slugify,
  uniqueSlug,
} from "./infer";

describe("slugify / ids", () => {
  it("makes stable slugs", () => {
    expect(slugify("Order Date (UTC)")).toBe("order_date_utc");
    expect(slugify("  Crème  Brûlée ")).toBe("creme_brulee");
    expect(slugify("2024 Revenue")).toBe("c_2024_revenue");
    expect(slugify("###")).toBe("column");
  });
  it("dedupes against taken ids", () => {
    const taken = new Set(["revenue", "revenue_2"]);
    expect(uniqueSlug("Revenue", taken)).toBe("revenue_3");
    expect(uniqueSlug("Units", taken)).toBe("units");
  });
  it("inferFields gives unique ids for colliding headers", () => {
    const fields = inferFields(["Sales", "sales", "SALES!"], [["a"], ["b"], ["c"]]);
    expect(fields.map((f) => f.id)).toEqual(["sales", "sales_2", "sales_3"]);
  });
});

describe("boolean", () => {
  it("accepts true/false and yes/no variants", () => {
    expect(detectBoolean(["true", "FALSE", "True"])).toBe(true);
    expect(detectBoolean(["yes", "No", null, ""])).toBe(true);
    expect(detectBoolean(["Y", "n", "y"])).toBe(true);
    expect(detectBoolean(["t", "f"])).toBe(true);
    expect(detectBoolean(["yes", "yes"])).toBe(true);
  });
  it("rejects single-letter-only columns without both values and non-boolean text", () => {
    expect(detectBoolean(["F", "F"])).toBe(false);
    expect(detectBoolean(["F", "M"])).toBe(false);
    expect(detectBoolean(["true", "maybe"])).toBe(false);
    expect(detectBoolean([])).toBe(false);
    expect(detectBoolean([null, ""])).toBe(false);
  });
  it("leaves 0/1 columns as numbers", () => {
    expect(detectBoolean(["0", "1", "1"])).toBe(false);
    expect(inferField("flag", ["0", "1", "1"]).type).toBe("number");
  });
});

describe("number", () => {
  it("plain integers and decimals", () => {
    expect(detectNumber(["1", "22", "-3", "+4"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["1.5", "22.25", "-0.5", ".5"])).toEqual({ decimalSeparator: "." });
  });
  it("en grouping", () => {
    expect(detectNumber(["1,234.56", "12,345,678.9", "5"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["1,234,567"])).toEqual({ decimalSeparator: "." });
  });
  it("de grouping", () => {
    expect(detectNumber(["1.234,56", "12.345.678,9", "5,5"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["1.234.567"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["1,5", "22,75"])).toEqual({ decimalSeparator: "," });
  });
  it("fr and swiss grouping", () => {
    expect(detectNumber(["1 234,56", "12 345,5"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["1 234,56"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["1 234,56"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["1 234.56"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["1'234.56", "5'000.00"])).toEqual({ decimalSeparator: "." });
  });
  it("ambiguous single-group values default to '.' unless another value decides", () => {
    expect(detectNumber(["1,234", "2,345"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["1.234", "2.345"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["1,234", "2,5"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["1.234", "2.5"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["0,123"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["0.123"])).toEqual({ decimalSeparator: "." });
  });
  it("currency symbols, codes, percent, negatives", () => {
    expect(detectNumber(["$1,234.50", "€5", "£ 7.25", "-$3.00", "$-3.00"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["1.234,50 €", "5 €"])).toEqual({ decimalSeparator: "," });
    expect(detectNumber(["USD 100", "EUR 200.5", "300 CHF"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["12%", "7.5 %", "-3%"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["(1,234.50)", "5"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber(["(5)", "-5"])).toEqual({ decimalSeparator: "." });
  });
  it("scientific notation", () => {
    expect(detectNumber(["1e5", "2.5E-3"])).toEqual({ decimalSeparator: "." });
  });
  it("ignores blanks / null tokens", () => {
    expect(detectNumber(["1", null, "", "N/A", "-", "null", "3"])).toEqual({ decimalSeparator: "." });
    expect(detectNumber([null, "", "n/a"])).toBeNull();
  });
  it("rejects mixed conventions and text", () => {
    expect(detectNumber(["1,234.56", "1.234,56"])).toBeNull();
    expect(detectNumber(["1", "2", "three"])).toBeNull();
    expect(detectNumber(["12abc"])).toBeNull();
    expect(detectNumber(["1,23,456"])).toBeNull();
    expect(detectNumber(["1.2.3"])).toBeNull();
  });
  it("rejects zero-padded codes", () => {
    expect(detectNumber(["007", "042"])).toBeNull();
    expect(detectNumber(["0", "10", "0.5"])).toEqual({ decimalSeparator: "." });
  });
});

describe("date", () => {
  it("ISO dates and timestamps need no format", () => {
    expect(detectDate(["2024-03-31", "2023-01-05"])).toEqual({ ambiguous: false });
    expect(detectDate(["2024-03-31T10:20:30", "2024-03-31 10:20", "2024-03-31T10:20:30.123Z"])).toEqual({
      ambiguous: false,
    });
    expect(detectDate(["2024-03-31T10:20:30+02:00"])).toEqual({ ambiguous: false });
  });
  it("rejects invalid ISO dates", () => {
    expect(detectDate(["2024-02-30"])).toBeNull();
    expect(detectDate(["2024-13-01"])).toBeNull();
    expect(detectDate(["2024-03-31T25:00:00"])).toBeNull();
  });
  it("DD/MM/YYYY when a day exceeds 12", () => {
    expect(detectDate(["31/03/2024", "05/04/2024"])).toEqual({ format: "%d/%m/%Y", ambiguous: false });
  });
  it("MM/DD/YYYY when the second part exceeds 12", () => {
    expect(detectDate(["03/31/2024", "04/05/2024"])).toEqual({ format: "%m/%d/%Y", ambiguous: false });
  });
  it("ambiguous slash dates default to day-first and are flagged", () => {
    const d = detectDate(["01/02/2024", "03/04/2024", "12/12/2024"]);
    expect(d).toEqual({ format: "%d/%m/%Y", ambiguous: true });
    expect(isDateAmbiguous(["01/02/2024", "03/04/2024"])).toBe(true);
    expect(isDateAmbiguous(["13/02/2024", "03/04/2024"])).toBe(false);
    expect(isDateAmbiguous(["2024-01-02"])).toBe(false);
    expect(isDateAmbiguous(["hello"])).toBe(false);
  });
  it("day/month validity uses the real calendar", () => {
    // 31/04 is invalid in both orders (April has 30 days; month 31 is invalid) -> not a date
    expect(detectDate(["31/04/2024"])).toBeNull();
    // 02/29/2024 only valid as m/d (leap year)
    expect(detectDate(["02/29/2024"])).toEqual({ format: "%m/%d/%Y", ambiguous: false });
    expect(detectDate(["29/02/2023"])).toBeNull();
  });
  it("dotted and dashed day-first", () => {
    expect(detectDate(["31.03.2024", "01.04.2024"])).toEqual({ format: "%d.%m.%Y", ambiguous: false });
    // dotted is never flagged, even if every day <= 12
    expect(detectDate(["01.02.2024"])).toEqual({ format: "%d.%m.%Y", ambiguous: false });
    expect(detectDate(["31-03-2024"])).toEqual({ format: "%d-%m-%Y", ambiguous: false });
    expect(detectDate(["01-02-2024"])).toEqual({ format: "%d-%m-%Y", ambiguous: true });
  });
  it("year first with slash / dots", () => {
    expect(detectDate(["2024/03/31", "2023/01/05"])).toEqual({ format: "%Y/%m/%d", ambiguous: false });
    expect(detectDate(["2024.03.31"])).toEqual({ format: "%Y.%m.%d", ambiguous: false });
  });
  it("optional time suffix", () => {
    expect(detectDate(["31/03/2024 10:20", "01/04/2024 23:59"])).toEqual({
      format: "%d/%m/%Y %H:%M",
      ambiguous: false,
    });
    expect(detectDate(["31/03/2024 10:20:30"])).toEqual({ format: "%d/%m/%Y %H:%M:%S", ambiguous: false });
    expect(detectDate(["03/31/2024 10:20 PM"])).toEqual({ format: "%m/%d/%Y %I:%M %p", ambiguous: false });
    expect(detectDate(["31/03/2024 24:00"])).toBeNull();
  });
  it("mixed time presence in non-ISO formats is rejected", () => {
    expect(detectDate(["31/03/2024", "31/03/2024 10:20"])).toBeNull();
  });
  it("two-digit years need all-2-digit parts", () => {
    expect(detectDate(["31/03/24"])).toEqual({ format: "%d/%m/%y", ambiguous: false });
    expect(detectDate(["1.2.3"])).toBeNull();
  });
  it("named months", () => {
    expect(detectDate(["12 Jan 2024", "5 Feb 2024"])).toEqual({ format: "%d %b %Y", ambiguous: false });
    expect(detectDate(["12 January 2024"])).toEqual({ format: "%d %B %Y", ambiguous: false });
    expect(detectDate(["Jan 12, 2024", "Feb 5, 2024"])).toEqual({ format: "%b %d, %Y", ambiguous: false });
    expect(detectDate(["12 Foo 2024"])).toBeNull();
  });
  it("rejects mixed formats and non-dates", () => {
    expect(detectDate(["2024-03-31", "31/03/2024"])).toBeNull();
    expect(detectDate(["31/03/2024", "2024/03/31"])).toBeNull();
    expect(detectDate(["hello", "world"])).toBeNull();
    expect(detectDate([])).toBeNull();
    expect(detectDate([null, ""])).toBeNull();
  });
  it("ignores blank tokens", () => {
    expect(detectDate(["31/03/2024", "", null, "N/A"])).toEqual({ format: "%d/%m/%Y", ambiguous: false });
  });
});

describe("inferField", () => {
  it.each([
    ["order_date", "Order date"],
    ["ship-to-zip", "Ship to zip"],
    ["revenueUSD", "Revenue USD"],
    ["USDRevenue", "USD revenue"],
    ["units", "Units"],
    ["net   revenue", "Net revenue"],
    ["Gross Margin", "Gross Margin"],
  ])("humanizes %s as %s while preserving the raw header and id", (sourceName, name) => {
    expect(inferField(sourceName, [])).toMatchObject({ id: slugify(sourceName), sourceName, name });
  });

  it("number -> metric with default sum, decimal separator recorded", () => {
    const f = inferField("Revenue", ["1.234,50", "99,00"]);
    expect(f).toMatchObject({
      id: "revenue",
      sourceName: "Revenue",
      name: "Revenue",
      type: "number",
      role: "metric",
      decimalSeparator: ",",
      defaultAgg: "sum",
    });
  });
  it("id-like and year-like numeric columns are dimensions", () => {
    expect(inferField("order_id", ["1", "2"]).role).toBe("dimension");
    expect(inferField("OrderId", ["1", "2"]).role).toBe("dimension");
    expect(inferField("Year", ["2020", "2021"])).toMatchObject({ type: "number", role: "dimension" });
    expect(inferField("Postal Code", ["12345", "23456"]).role).toBe("dimension");
    expect(inferField("Units", ["1", "2"]).role).toBe("metric");
    expect(isIdLikeName("Paid")).toBe(false);
    expect(isIdLikeName("Solid")).toBe(false);
  });
  it("date: ISO has no dateFormat, others carry it, ambiguity is flagged", () => {
    const iso = inferField("Created", ["2024-01-02", "2024-02-03"]);
    expect(iso).toMatchObject({ type: "date", role: "dimension" });
    expect(iso.dateFormat).toBeUndefined();
    expect(iso.dateFormatAmbiguous).toBeUndefined();

    const dmy = inferField("Date", ["31/01/2024", "01/02/2024"]);
    expect(dmy.dateFormat).toBe("%d/%m/%Y");
    expect(dmy.dateFormatAmbiguous).toBeUndefined();

    const amb = inferField("Date", ["01/02/2024", "03/04/2024"]);
    expect(amb.dateFormat).toBe("%d/%m/%Y");
    expect(amb.dateFormatAmbiguous).toBe(true);
  });
  it("boolean and text", () => {
    expect(inferField("Returned", ["true", "false"])).toMatchObject({ type: "boolean", role: "dimension" });
    expect(inferField("Country", ["DE", "FR", "US"])).toMatchObject({ type: "text", role: "dimension" });
    expect(inferField("Empty", [null, "", "N/A"]).type).toBe("text");
  });
  it("numbers beat dates beat text for ambiguous-looking values", () => {
    expect(inferField("x", ["2024", "2025"]).type).toBe("number");
    expect(inferField("x", ["1.5", "2.5"]).type).toBe("number");
  });
  it("respects taken ids", () => {
    expect(inferField("Sales", ["1"], new Set(["sales"])).id).toBe("sales_2");
  });
});

describe("fieldDefaultsForType", () => {
  it("number picks decimal separator from the sample and clears date settings", () => {
    const p = fieldDefaultsForType("number", "Price", ["1.234,5"]);
    expect(p).toMatchObject({ type: "number", role: "metric", decimalSeparator: ",", defaultAgg: "sum" });
    expect(p.dateFormat).toBeUndefined();
  });
  it("date picks the format from the sample", () => {
    const p = fieldDefaultsForType("date", "When", ["31/01/2024"]);
    expect(p).toMatchObject({ type: "date", role: "dimension", dateFormat: "%d/%m/%Y" });
    expect(fieldDefaultsForType("date", "When", ["01/02/2024"]).dateFormatAmbiguous).toBe(true);
    expect(fieldDefaultsForType("date", "When", ["nope"]).dateFormat).toBeUndefined();
  });
  it("text/boolean clear everything type specific", () => {
    const p = fieldDefaultsForType("text", "Revenue", ["1"]);
    expect(p).toMatchObject({ type: "text", role: "dimension" });
    expect(p.decimalSeparator).toBeUndefined();
  });
});

describe("mergeInferredFields (refresh)", () => {
  const existing = [
    { id: "date", sourceName: "Date", name: "Order date", type: "date" as const, role: "dimension" as const, dateFormat: "%d/%m/%Y" },
    { id: "rev", sourceName: "Revenue", name: "Rev", type: "text" as const, role: "dimension" as const, typeOverridden: true },
    { id: "units", sourceName: "Units", name: "Qty", type: "number" as const, role: "dimension" as const, decimalSeparator: "." as const },
    { id: "gone", sourceName: "Gone", name: "Gone", type: "text" as const, role: "dimension" as const },
  ];
  it("keeps names, ids and overrides; refreshes the rest; handles new and removed columns", () => {
    const inferred = [
      { id: "date", sourceName: "Date", name: "Date", type: "date" as const, role: "dimension" as const, dateFormat: "%m/%d/%Y" },
      { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number" as const, role: "metric" as const },
      { id: "units", sourceName: "Units", name: "Units", type: "number" as const, role: "metric" as const, decimalSeparator: "." as const },
      { id: "date", sourceName: "Date 2", name: "Date 2", type: "text" as const, role: "dimension" as const },
    ];
    const merged = mergeInferredFields(existing, inferred);
    expect(merged.map((f) => f.sourceName)).toEqual(["Date", "Revenue", "Units", "Date 2"]);
    expect(merged[0]).toMatchObject({ id: "date", name: "Order date", dateFormat: "%m/%d/%Y" });
    expect(merged[1]).toBe(existing[1]); // overridden: untouched
    expect(merged[2]).toMatchObject({ id: "units", name: "Qty", role: "dimension" }); // role kept: same type
    expect(merged[3]!.id).toBe("date_2");
  });
  it("keeps calculated fields and reserves their ids when new columns are discovered", () => {
    const calculated = { ...existing[2]!, id: "total", name: "Total", sourceName: "", formula: "[units] * 2" };
    const physical = [{ ...existing[2]!, id: "total", sourceName: "Total" }];
    const merged = mergeInferredFields([...existing, calculated], physical);
    expect(merged).toEqual([{ ...physical[0], id: "total_2" }, calculated]);
    expect(schemaSignature(merged)).toBe(schemaSignature(merged.slice(0, 1)));
  });

  it("takes the inferred role when the type changed", () => {
    const m = mergeInferredFields(
      [{ id: "x", sourceName: "X", name: "X", type: "text", role: "dimension" }],
      [{ id: "x", sourceName: "X", name: "X", type: "number", role: "metric", defaultAgg: "sum" }],
    );
    expect(m[0]).toMatchObject({ type: "number", role: "metric" });
  });
});

describe("schemaSignature", () => {
  it("changes only with type-affecting properties", () => {
    const f = { id: "a", sourceName: "A", name: "A", type: "date" as const, role: "dimension" as const, dateFormat: "%d/%m/%Y" };
    const base = schemaSignature([f]);
    expect(schemaSignature([{ ...f, name: "Renamed", role: "metric" }])).toBe(base);
    expect(schemaSignature([{ ...f, dateFormat: "%m/%d/%Y" }])).not.toBe(base);
    expect(schemaSignature([{ ...f, type: "text" }])).not.toBe(base);
  });
});
