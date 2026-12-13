import { describe, expect, it } from "vitest";
import type { DataWidget, Report } from "../document/types";
import {
  URL_NAME_MAX_LENGTH,
  disambiguateUrlName,
  isAutoUrlName,
  isValidUrlName,
  slugifyUrlName,
  takenUrlNames,
  uniqueUrlName,
  urlNameOnFieldChange,
  validateUrlName,
} from "./urlNames";

function control(id: string, urlName?: string, type: DataWidget["type"] = "dropdown"): DataWidget {
  return {
    id,
    type,
    dataSourceId: "ds1",
    layout: { x: 0, y: 0, w: 4, h: 2 },
    query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
    style: {},
    ...(urlName !== undefined ? { urlName } : {}),
  };
}

describe("slugifyUrlName", () => {
  it("turns field names into lowercase snake_case URL slugs", () => {
    expect(slugifyUrlName("Region")).toBe("region");
    expect(slugifyUrlName("Order date")).toBe("order_date");
    expect(slugifyUrlName("Order Date (UTC)")).toBe("order_date_utc");
    expect(slugifyUrlName("  Crème  Brûlée ")).toBe("creme_brulee");
    expect(slugifyUrlName("Sales & Marketing")).toBe("sales_marketing");
    expect(slugifyUrlName("2024 Revenue")).toBe("2024_revenue");
    expect(slugifyUrlName("Q1-2025")).toBe("q1_2025");
  });

  it("falls back to 'control' when no ASCII letters or digits remain", () => {
    expect(slugifyUrlName("")).toBe("control");
    expect(slugifyUrlName("   ")).toBe("control");
    expect(slugifyUrlName("###")).toBe("control");
    expect(slugifyUrlName("売上")).toBe("control");
  });

  it("caps long field names cleanly without leaving a trailing underscore", () => {
    const slug = slugifyUrlName("Very Long Field Name With Many Words That Exceeds Forty Eight Characters Easily");
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith("_")).toBe(false);
    expect(isValidUrlName(slug)).toBe(true);
  });
});

describe("isValidUrlName", () => {
  it("accepts lowercase letters, digits, underscores and hyphens starting with a letter or digit", () => {
    for (const name of ["region", "order_date", "region_2", "order-date", "2024_q1", "a", "0"]) {
      expect(isValidUrlName(name), name).toBe(true);
    }
  });

  it("rejects empty strings, uppercase, spaces, punctuation, leading separators and overly long names", () => {
    for (const bad of [
      "",
      " ",
      "Region",
      "order date",
      "region ",
      " region",
      "a&b",
      "a=b",
      "a?b",
      "a#b",
      "a/b",
      "a.b",
      "_region",
      "-region",
      "café",
      "a".repeat(URL_NAME_MAX_LENGTH + 1),
    ]) {
      expect(isValidUrlName(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isValidUrlName("a".repeat(URL_NAME_MAX_LENGTH))).toBe(true);
  });
});

describe("uniqueUrlName & disambiguateUrlName", () => {
  it("uses the bare slug when unused and appends _2, _3, ... on collisions without mutating taken", () => {
    const taken = new Set<string>();
    expect(uniqueUrlName("Region", taken)).toBe("region");
    expect(taken.size).toBe(0);

    taken.add("region");
    expect(uniqueUrlName("Region", taken)).toBe("region_2");

    taken.add("region_2");
    expect(uniqueUrlName("Region", taken)).toBe("region_3");

    expect(uniqueUrlName("Region", new Set(["region", "region_3"]))).toBe("region_2");
  });

  it("preserves valid hyphenated bases when disambiguating duplicates and stays within the length limit", () => {
    expect(disambiguateUrlName("order-date", new Set(["order-date"]))).toBe("order-date_2");
    const maxLen = "a".repeat(URL_NAME_MAX_LENGTH);
    const next = disambiguateUrlName(maxLen, new Set([maxLen]));
    expect(next).not.toBe(maxLen);
    expect(isValidUrlName(next)).toBe(true);
  });
});

describe("takenUrlNames", () => {
  const report: Pick<Report, "pages"> = {
    pages: [
      {
        id: "p1",
        name: "Overview",
        widgets: [
          control("c1", "region"),
          control("c2"),
          { id: "chart1", type: "bar", dataSourceId: "ds1", layout: { x: 0, y: 0, w: 6, h: 4 }, query: { dimensions: [], metrics: [], filters: [], sort: [] }, style: {}, urlName: "ignored_chart" },
          { id: "deco1", kind: "shape", layout: { x: 0, y: 0, w: 4, h: 4 } },
        ],
      },
      {
        id: "p2",
        name: "Details",
        widgets: [control("c3", "order_date", "daterange")],
      },
    ],
  };

  it("collects control URL names across all pages and ignores charts, decorations and unnamed controls", () => {
    expect(takenUrlNames(report)).toEqual(new Set(["region", "order_date"]));
  });

  it("excludes the edited control id so keeping its own name is allowed", () => {
    expect(takenUrlNames(report, "c1")).toEqual(new Set(["order_date"]));
  });
});

describe("validateUrlName", () => {
  const taken = new Set(["region", "order_date"]);

  it("accepts empty string as clearing the URL name", () => {
    expect(validateUrlName("", taken)).toEqual({ ok: true, value: undefined });
  });

  it("accepts a valid, unused URL name", () => {
    expect(validateUrlName("sales_region", taken)).toEqual({ ok: true, value: "sales_region" });
  });

  it("refuses duplicates with a message", () => {
    const res = validateUrlName("region", taken);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected duplicate URL name error");
    expect(res.error).toMatch(/already/i);
  });

  it("refuses invalid characters and whitespace with a message", () => {
    for (const bad of ["Region", "order date", "a&b", "a=b", " ", "_foo"]) {
      const res = validateUrlName(bad, taken);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses names over the max length", () => {
    const res = validateUrlName("a".repeat(URL_NAME_MAX_LENGTH + 1), taken);
    expect(res.ok).toBe(false);
  });
});

describe("isAutoUrlName", () => {
  it("recognises the bare field slug and numeric _N disambiguation suffixes", () => {
    expect(isAutoUrlName("region", "Region")).toBe(true);
    expect(isAutoUrlName("region_2", "Region")).toBe(true);
    expect(isAutoUrlName("region_10", "Region")).toBe(true);
    expect(isAutoUrlName("order_date", "Order Date")).toBe(true);
    expect(isAutoUrlName("order_date_3", "Order Date")).toBe(true);
    expect(isAutoUrlName("creme_brulee_2", "  Crème  Brûlée ")).toBe(true);
    expect(isAutoUrlName("control", "###")).toBe(true);
    expect(isAutoUrlName("control_2", "###")).toBe(true);

    const longName = "Very Long Field Name With Many Words That Exceeds Forty Eight Characters Easily";
    const longSlug = slugifyUrlName(longName);
    expect(isAutoUrlName(longSlug, longName)).toBe(true);
    expect(isAutoUrlName(`${longSlug}_2`, longName)).toBe(true);
  });

  it("treats customised names and non-numeric suffixes as non-auto", () => {
    for (const custom of ["market", "sales_region", "region_emea", "region-2", "region_2_extra", "region_", "region_0", "region_02", ""]) {
      expect(isAutoUrlName(custom, "Region"), JSON.stringify(custom)).toBe(false);
    }
  });
});

describe("urlNameOnFieldChange", () => {
  it("re-derives an auto-derived URL name (bare or suffixed) from the new field name, unique against taken", () => {
    const taken = new Set(["country"]);
    expect(urlNameOnFieldChange("region", "Region", "Channel", taken)).toBe("channel");
    expect(urlNameOnFieldChange("region_2", "Region", "Channel", taken)).toBe("channel");
    expect(urlNameOnFieldChange("region", "Region", "Country", taken)).toBe("country_2");
    expect(urlNameOnFieldChange("region_3", "Region", "Country", new Set(["country", "country_2"]))).toBe("country_3");
    expect(taken).toEqual(new Set(["country"]));
  });

  it("keeps customised URL names unchanged", () => {
    expect(urlNameOnFieldChange("market", "Region", "Country", new Set())).toBe("market");
    expect(urlNameOnFieldChange("region_emea", "Region", "Country", new Set())).toBe("region_emea");
    expect(urlNameOnFieldChange("region-2", "Region", "Country", new Set())).toBe("region-2");
  });

  it("keeps unnamed legacy controls unnamed", () => {
    expect(urlNameOnFieldChange(undefined, "Region", "Country", new Set())).toBeUndefined();
  });

  it("keeps the current URL name when the old or new field name is missing", () => {
    expect(urlNameOnFieldChange("region", undefined, "Country", new Set())).toBe("region");
    expect(urlNameOnFieldChange("region", "Region", undefined, new Set())).toBe("region");
  });
});
