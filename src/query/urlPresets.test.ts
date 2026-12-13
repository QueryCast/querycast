import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { ControlType, DataSource, DataWidget, Field, FilterClause, FilterState, Report } from "../document/types";
import {
  addressWithPresets,
  buildUrlWithPresets,
  encodeControlPreset,
  encodeFilterPresets,
  filtersFromUrlPresets,
  parseControlPreset,
  presetParamsFromLocation,
  presetUrlNames,
  viewHashPresets,
} from "./urlPresets";

const fields: Field[] = [
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "channel", sourceName: "Channel", name: "Channel", type: "text", role: "dimension" },
  { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "tier", sourceName: "Tier", name: "Tier", type: "number", role: "dimension" },
  { id: "active", sourceName: "Active", name: "Active", type: "boolean", role: "dimension" },
  { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" },
];

const ds: DataSource = {
  id: "ds1",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  fields,
};

const fieldById = (id: string) => fields.find((f) => f.id === id) ?? null;

function control(
  id: string,
  type: ControlType,
  fieldId: string,
  extra: Partial<DataWidget> = {},
): DataWidget {
  return {
    id,
    type,
    dataSourceId: "ds1",
    layout: { x: 0, y: 0, w: 6, h: 2 },
    query: { dimensions: [{ fieldId }], metrics: [], filters: [], sort: [] },
    style: {},
    ...extra,
  };
}

function makeReport(widgets: DataWidget[], page2Widgets: DataWidget[] = [], calendar?: Report["calendar"]): Report {
  const report = createEmptyReport("Presets Test");
  report.dataSources = [ds];
  report.pages[0]!.widgets = widgets;
  if (page2Widgets.length > 0) {
    report.pages.push({ id: "p2", name: "Page 2", widgets: page2Widgets });
  }
  if (calendar) report.calendar = calendar;
  return report;
}

const TODAY = "2026-11-27";

describe("parseControlPreset & encodeControlPreset", () => {
  describe("dropdown, multiselect, and fixedlist", () => {
    const dd = control("c_dd", "dropdown", "region", { urlName: "region" });
    const ms = control("c_ms", "multiselect", "channel", { urlName: "channel" });
    const fl = control("c_fl", "fixedlist", "region", { urlName: "fixed_region" });
    const numDd = control("c_num_dd", "dropdown", "tier", { urlName: "tier" });
    const boolMs = control("c_bool_ms", "multiselect", "active", { urlName: "active_list" });

    it("parses single and comma-separated text values", () => {
      expect(parseControlPreset(dd, fieldById("region"), "EMEA")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
      });
      expect(parseControlPreset(ms, fieldById("channel"), "Web,Retail,Partner")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["Web", "Retail", "Partner"] },
      });
      expect(parseControlPreset(fl, fieldById("region"), "APAC,EMEA")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC", "EMEA"] },
      });
    });

    it("deduplicates repeated values and preserves spaces within values", () => {
      expect(parseControlPreset(ms, fieldById("channel"), "North America,EMEA,North America")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["North America", "EMEA"] },
      });
    });

    it("escapes and unescapes values containing commas, backslashes, and null blanks", () => {
      const clause: FilterClause = {
        kind: "in",
        dimension: { fieldId: "channel" },
        values: ["Smith, Inc.", "A\\B", "\\0", null],
      };
      const encoded = encodeControlPreset(ms, fieldById("channel"), clause);
      expect(encoded).toBe("Smith\\, Inc.,A\\\\B,\\\\0,\\0");
      expect(parseControlPreset(ms, fieldById("channel"), encoded!)).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["Smith, Inc.", "A\\B", "\\0", null] },
      });
    });

    it("parses and encodes number and boolean list controls with strict validation", () => {
      expect(parseControlPreset(numDd, fieldById("tier"), "1,2.5,-3")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "tier" }, values: [1, 2.5, -3] },
      });
      expect(parseControlPreset(numDd, fieldById("tier"), "1,abc")).toEqual({ ok: false });
      expect(parseControlPreset(numDd, fieldById("tier"), "NaN")).toEqual({ ok: false });
      expect(parseControlPreset(numDd, fieldById("tier"), "Infinity")).toEqual({ ok: false });
      expect(
        encodeControlPreset(numDd, fieldById("tier"), { kind: "in", dimension: { fieldId: "tier" }, values: [1, 2.5] }),
      ).toBe("1,2.5");

      expect(parseControlPreset(boolMs, fieldById("active"), "true,false")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "active" }, values: [true, false] },
      });
      expect(parseControlPreset(boolMs, fieldById("active"), "yes")).toEqual({ ok: false });
      expect(
        encodeControlPreset(boolMs, fieldById("active"), { kind: "in", dimension: { fieldId: "active" }, values: [true] }),
      ).toBe("true");
    });

    it("treats empty string as clearing to All and rejects malformed comma lists", () => {
      expect(parseControlPreset(dd, fieldById("region"), "")).toEqual({ ok: true, clause: null });
      expect(encodeControlPreset(dd, fieldById("region"), null)).toBe("");
      expect(parseControlPreset(dd, fieldById("region"), ",")).toEqual({ ok: false });
      expect(parseControlPreset(dd, fieldById("region"), "EMEA,")).toEqual({ ok: false });
      expect(parseControlPreset(dd, fieldById("region"), ",EMEA")).toEqual({ ok: false });
      expect(parseControlPreset(dd, fieldById("region"), "EMEA,,APAC")).toEqual({ ok: false });
    });
  });

  describe("daterange", () => {
    const dr = control("c_date", "daterange", "order_date", { urlName: "order_date" });
    const field = fieldById("order_date");

    it("parses date preset ids including 'all' and fiscal presets", () => {
      expect(parseControlPreset(dr, field, "last7", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2026-11-21", to: "2026-11-27" },
      });
      expect(parseControlPreset(dr, field, "thisMonth", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2026-11-01", to: "2026-11-27" },
      });
      expect(parseControlPreset(dr, field, "all", { today: TODAY })).toEqual({
        ok: true,
        clause: null,
      });
      expect(
        parseControlPreset(dr, field, "thisFiscalYear", { today: TODAY, calendar: { fiscalYearStartMonth: 7 } }),
      ).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2026-07-01", to: "2026-11-27" },
      });
    });

    it("parses closed, open-ended, and single-day ISO date ranges", () => {
      expect(parseControlPreset(dr, field, "2024-01-01..2024-03-31", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-01-01", to: "2024-03-31" },
      });
      expect(parseControlPreset(dr, field, "2024-01-01/2024-03-31", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-01-01", to: "2024-03-31" },
      });
      expect(parseControlPreset(dr, field, "2024-01-01,2024-03-31", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-01-01", to: "2024-03-31" },
      });
      expect(parseControlPreset(dr, field, "2024-01-01..", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-01-01" },
      });
      expect(parseControlPreset(dr, field, "..2024-03-31", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, to: "2024-03-31" },
      });
      expect(parseControlPreset(dr, field, "2024-03-15", { today: TODAY })).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-03-15", to: "2024-03-15" },
      });
    });

    it("rejects invalid date preset ids, impossible calendar dates, and inverted ranges", () => {
      for (const bad of ["", "last99", "2024-02-30", "2024-13-01..2024-13-31", "2024-05-01..2024-01-01", "..", "2024-1-1", "abc"]) {
        expect(parseControlPreset(dr, field, bad, { today: TODAY }), bad).toEqual({ ok: false });
      }
    });

    it("encodes matching preset ids, custom ISO ranges, open bounds, and 'all'", () => {
      expect(encodeControlPreset(dr, field, null, { today: TODAY })).toBe("all");
      expect(
        encodeControlPreset(
          dr,
          field,
          { kind: "range", dimension: { fieldId: "order_date" }, from: "2026-11-21", to: "2026-11-27" },
          { today: TODAY },
        ),
      ).toBe("last7");
      expect(
        encodeControlPreset(
          dr,
          field,
          { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-01-01", to: "2024-03-31" },
          { today: TODAY },
        ),
      ).toBe("2024-01-01..2024-03-31");
      expect(
        encodeControlPreset(dr, field, { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-01-01" }, { today: TODAY }),
      ).toBe("2024-01-01..");
      expect(
        encodeControlPreset(dr, field, { kind: "range", dimension: { fieldId: "order_date" }, to: "2024-03-31" }, { today: TODAY }),
      ).toBe("..2024-03-31");
    });
  });

  describe("slider", () => {
    const sl = control("c_slider", "slider", "revenue", { urlName: "revenue" });
    const field = fieldById("revenue");

    it("parses a single number, closed/open numeric ranges, negative numbers, and 'all'", () => {
      expect(parseControlPreset(sl, field, "100")).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "revenue" }, from: 100 },
      });
      expect(parseControlPreset(sl, field, "-5.5")).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "revenue" }, from: -5.5 },
      });
      expect(parseControlPreset(sl, field, "100..250")).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "revenue" }, from: 100, to: 250 },
      });
      expect(parseControlPreset(sl, field, "-50..-10")).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "revenue" }, from: -50, to: -10 },
      });
      expect(parseControlPreset(sl, field, "100..")).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "revenue" }, from: 100 },
      });
      expect(parseControlPreset(sl, field, "..250")).toEqual({
        ok: true,
        clause: { kind: "range", dimension: { fieldId: "revenue" }, to: 250 },
      });
      expect(parseControlPreset(sl, field, "all")).toEqual({ ok: true, clause: null });
    });

    it("rejects non-numbers, empty string, inverted ranges, and malformed ranges", () => {
      for (const bad of ["", " ", "abc", "NaN", "Infinity", "-Infinity", "0x10", "250..100", "..", "1..2..3"]) {
        expect(parseControlPreset(sl, field, bad), JSON.stringify(bad)).toEqual({ ok: false });
      }
    });

    it("encodes slider clauses cleanly for round-trip", () => {
      expect(encodeControlPreset(sl, field, null)).toBe("all");
      expect(encodeControlPreset(sl, field, { kind: "range", dimension: { fieldId: "revenue" }, from: 100, to: 250 })).toBe(
        "100..250",
      );
      expect(encodeControlPreset(sl, field, { kind: "range", dimension: { fieldId: "revenue" }, from: 100 })).toBe("100");
      expect(encodeControlPreset(sl, field, { kind: "range", dimension: { fieldId: "revenue" }, to: 250 })).toBe("..250");
    });
  });

  describe("input", () => {
    const inp = control("c_input", "input", "customer", { urlName: "customer" });
    const field = fieldById("customer");

    it("parses trimmed text and clears on blank text", () => {
      expect(parseControlPreset(inp, field, "Acme")).toEqual({
        ok: true,
        clause: { kind: "contains", dimension: { fieldId: "customer" }, text: "Acme" },
      });
      expect(parseControlPreset(inp, field, "  Acme Corp  ")).toEqual({
        ok: true,
        clause: { kind: "contains", dimension: { fieldId: "customer" }, text: "Acme Corp" },
      });
      expect(parseControlPreset(inp, field, "")).toEqual({ ok: true, clause: null });
      expect(parseControlPreset(inp, field, "   ")).toEqual({ ok: true, clause: null });
    });

    it("encodes contains text and empty string when cleared", () => {
      expect(encodeControlPreset(inp, field, { kind: "contains", dimension: { fieldId: "customer" }, text: "Acme" })).toBe(
        "Acme",
      );
      expect(encodeControlPreset(inp, field, null)).toBe("");
    });
  });

  describe("checkbox", () => {
    const cb = control("c_cb", "checkbox", "active", { urlName: "active" });
    const field = fieldById("active");

    it("parses 'true' and 'false' and rejects anything else", () => {
      expect(parseControlPreset(cb, field, "true")).toEqual({
        ok: true,
        clause: { kind: "in", dimension: { fieldId: "active" }, values: [true] },
      });
      expect(parseControlPreset(cb, field, "false")).toEqual({ ok: true, clause: null });
      for (const bad of ["", "1", "0", "yes", "no", "TRUE", "maybe"]) {
        expect(parseControlPreset(cb, field, bad), JSON.stringify(bad)).toEqual({ ok: false });
      }
    });

    it("encodes checked as 'true' and unchecked as 'false'", () => {
      expect(encodeControlPreset(cb, field, { kind: "in", dimension: { fieldId: "active" }, values: [true] })).toBe("true");
      expect(encodeControlPreset(cb, field, null)).toBe("false");
    });
  });

  it("rejects presets when the control has no field or mismatched field type", () => {
    const missingField = control("c_missing", "dropdown", "gone", { urlName: "gone" });
    expect(parseControlPreset(missingField, null, "EMEA")).toEqual({ ok: false });
    const badSlider = control("c_bad_slider", "slider", "region", { urlName: "bad" });
    expect(parseControlPreset(badSlider, fieldById("region"), "100")).toEqual({ ok: false });
    const badDate = control("c_bad_date", "daterange", "region", { urlName: "bad" });
    expect(parseControlPreset(badDate, fieldById("region"), "last7", { today: TODAY })).toEqual({ ok: false });
    const badCheckbox = control("c_bad_cb", "checkbox", "region", { urlName: "bad" });
    expect(parseControlPreset(badCheckbox, fieldById("region"), "true")).toEqual({ ok: false });
  });
});

describe("filtersFromUrlPresets & encodeFilterPresets & buildUrlWithPresets", () => {
  const report = makeReport(
    [
      control("c_dd", "dropdown", "region", {
        urlName: "region",
        defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
      }),
      control("c_ms", "multiselect", "channel", { urlName: "channel" }),
      control("c_date", "daterange", "order_date", {
        urlName: "order_date",
        defaultDateRange: { kind: "relative", preset: "last30" },
      }),
      control("c_slider", "slider", "revenue", {
        urlName: "revenue",
        defaultFilter: { kind: "range", dimension: { fieldId: "revenue" }, from: 10, to: 500 },
      }),
      control("c_input", "input", "customer", {
        urlName: "customer",
        defaultFilter: { kind: "contains", dimension: { fieldId: "customer" }, text: "Initial" },
      }),
      control("c_cb", "checkbox", "active", {
        urlName: "active",
        defaultFilter: { kind: "in", dimension: { fieldId: "active" }, values: [true] },
      }),
      control("c_unnamed", "dropdown", "region", {
        defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] },
      }),
    ],
    [control("c_p2", "fixedlist", "channel", { urlName: "p2_channel" })],
  );

  it("overrides saved defaults from URL presets, ignores unknown keys and unnamed controls, and keeps defaults on invalid values", () => {
    const filters = filtersFromUrlPresets(
      report,
      "?region=APAC&channel=Web,Retail&order_date=2024-01-01..2024-01-31&revenue=notanumber&customer=Acme&active=false&p2_channel=Partner&unknown=123&c_unnamed=EMEA",
      { today: TODAY },
    );

    expect(filters.c_dd?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
    expect(filters.c_ms?.clause).toEqual({ kind: "in", dimension: { fieldId: "channel" }, values: ["Web", "Retail"] });
    expect(filters.c_date?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "order_date" },
      from: "2024-01-01",
      to: "2024-01-31",
    });
    expect(filters.c_input?.clause).toEqual({ kind: "contains", dimension: { fieldId: "customer" }, text: "Acme" });
    expect(filters.c_cb).toBeUndefined(); // false overrode checked default
    expect(filters.c_p2?.clause).toEqual({ kind: "in", dimension: { fieldId: "channel" }, values: ["Partner"] });

    // Invalid slider value left at its saved default
    expect(filters.c_slider?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "revenue" },
      from: 10,
      to: 500,
    });

    expect(filters.c_unnamed?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
  });

  it("handles a date range control whose default is a named period just like a fixed default", () => {
    const namedReport: Report = {
      ...makeReport([
        control("c_named", "daterange", "order_date", {
          urlName: "period",
          defaultDateRange: { kind: "named", periodId: "p_promo" },
        }),
      ]),
      namedPeriods: [
        { id: "p_promo", name: "Promo season", from: "2024-03-01", to: "2024-05-31" },
        { id: "p_winter", name: "Winter", from: "2024-06-01", to: "2024-08-31" },
      ],
    };

    // No query params -> starts at the named period's dates, and encodes no URL param.
    const initial = filtersFromUrlPresets(namedReport, "", { today: TODAY });
    expect(initial.c_named?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "order_date" },
      from: "2024-03-01",
      to: "2024-05-31",
    });
    expect(encodeFilterPresets(namedReport, initial, { today: TODAY }).toString()).toBe("");

    // Switching to another named period's dates encodes as from..to (like a fixed range).
    const changed: FilterState = {
      c_named: {
        dataSourceId: "ds1",
        sourceWidgetId: "c_named",
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-06-01", to: "2024-08-31" },
      },
    };
    expect(Array.from(encodeFilterPresets(namedReport, changed, { today: TODAY }).entries())).toEqual([
      ["period", "2024-06-01..2024-08-31"],
    ]);

    expect(Array.from(encodeFilterPresets(namedReport, {}, { today: TODAY }).entries())).toEqual([["period", "all"]]);

    // A URL param overrides the named default.
    const overridden = filtersFromUrlPresets(namedReport, "?period=2024-01-01..2024-01-31", { today: TODAY });
    expect(overridden.c_named?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "order_date" },
      from: "2024-01-01",
      to: "2024-01-31",
    });
  });

  it("encodes only named controls whose current values differ from defaults (ignoring cross-filters and unnamed controls)", () => {
    const defaults = filtersFromUrlPresets(report, "", { today: TODAY });
    expect(encodeFilterPresets(report, defaults, { today: TODAY }).toString()).toBe("");

    const changed: FilterState = {
      ...defaults,
      c_dd: { dataSourceId: "ds1", sourceWidgetId: "c_dd", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } },
      c_unnamed: { dataSourceId: "ds1", sourceWidgetId: "c_unnamed", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["NA"] } },
      "xf:bar1": { dataSourceId: "ds1", sourceWidgetId: "bar1", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] } },
    };
    const params = encodeFilterPresets(report, changed, { today: TODAY });
    expect(Array.from(params.entries())).toEqual([["region", "APAC"]]);
  });

  it("round-trips every control type including clearing defaulted controls and preserves #view hash", () => {
    const custom: FilterState = {
      // Cleared defaulted dropdown (region default was EMEA)
      c_ms: { dataSourceId: "ds1", sourceWidgetId: "c_ms", clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["Web", "Partner"] } },
      c_date: {
        dataSourceId: "ds1",
        sourceWidgetId: "c_date",
        clause: { kind: "range", dimension: { fieldId: "order_date" }, from: "2024-06-01", to: "2024-06-30" },
      },
      c_slider: { dataSourceId: "ds1", sourceWidgetId: "c_slider", clause: { kind: "range", dimension: { fieldId: "revenue" }, from: 50, to: 200 } },
      // Cleared defaulted input (default was "Initial")
      // Unchecked defaulted checkbox (default was checked)
      // Unnamed control stays at its default
      c_unnamed: { dataSourceId: "ds1", sourceWidgetId: "c_unnamed", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } },
      c_p2: { dataSourceId: "ds1", sourceWidgetId: "c_p2", clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["Retail"] } },
    };

    const viewUrl = buildUrlWithPresets("https://studio.example.com/r/rep1?stale=1#view", report, custom, { today: TODAY });
    const parsedViewUrl = new URL(viewUrl);
    expect(parsedViewUrl.pathname).toBe("/r/rep1");
    expect(parsedViewUrl.hash).toBe("#view");
    expect(parsedViewUrl.searchParams.has("stale")).toBe(false);

    const shareUrl = buildUrlWithPresets("https://studio.example.com/s/secret_tok", report, custom, { today: TODAY });
    const parsedShareUrl = new URL(shareUrl);
    expect(parsedShareUrl.pathname).toBe("/s/secret_tok");
    expect(parsedShareUrl.hash).toBe("");

    const restored = filtersFromUrlPresets(report, parsedShareUrl.search, { today: TODAY });
    expect(restored).toEqual(custom);
  });

  it("round-trips clearing defaulted daterange ('all') and defaulted slider ('all')", () => {
    const clearedAll: FilterState = {
      // Keep only unnamed default; clear every named defaulted control!
      c_unnamed: { dataSourceId: "ds1", sourceWidgetId: "c_unnamed", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } },
    };
    const url = buildUrlWithPresets("https://studio.example.com/s/tok", report, clearedAll, { today: TODAY });
    const parsed = new URL(url);
    expect(parsed.searchParams.get("region")).toBe("");
    expect(parsed.searchParams.get("order_date")).toBe("all");
    expect(parsed.searchParams.get("revenue")).toBe("all");
    expect(parsed.searchParams.get("customer")).toBe("");
    expect(parsed.searchParams.get("active")).toBe("false");

    const restored = filtersFromUrlPresets(report, parsed.search, { today: TODAY });
    expect(restored).toEqual(clearedAll);
  });
});

describe("presetParamsFromLocation & addressWithPresets (address bar follows the filters)", () => {
  const report = makeReport([
    control("c_dd", "dropdown", "region", {
      urlName: "region",
      defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
    }),
    control("c_cb", "checkbox", "active", { urlName: "active" }),
    control("c_unnamed", "dropdown", "channel"),
  ]);
  const defaults = filtersFromUrlPresets(report, "", { today: TODAY });
  const apac: FilterState = {
    ...defaults,
    c_dd: { dataSourceId: "ds1", sourceWidgetId: "c_dd", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } },
  };
  const loc = (pathname: string, search = "", hash = "") => ({ pathname, search, hash });

  it("reads presets from the real query string", () => {
    expect(Array.from(presetParamsFromLocation(loc("/s/tok", "?region=APAC")).entries())).toEqual([["region", "APAC"]]);
  });

  it("reads presets from a query inside the #view hash", () => {
    expect(Array.from(presetParamsFromLocation(loc("/r/r1", "", "#view?region=EMEA&active=true")).entries())).toEqual([
      ["region", "EMEA"],
      ["active", "true"],
    ]);
  });

  it("lets the real query string win over the #view hash query on conflicts", () => {
    const params = presetParamsFromLocation(loc("/r/r1", "?region=APAC", "#view?region=EMEA&active=true"));
    expect(params.getAll("region")).toEqual(["APAC"]);
    expect(params.get("active")).toBe("true");
  });

  it("ignores a query in a non-view hash", () => {
    expect(presetParamsFromLocation(loc("/r/r1", "", "#gallery?region=EMEA")).toString()).toBe("");
  });

  it("presets a report from a #view hash query", () => {
    const filters = filtersFromUrlPresets(report, presetParamsFromLocation(loc("/r/r1", "", "#view?region=APAC")), { today: TODAY });
    expect(filters.c_dd?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
  });

  it("writes non-default named controls into the query, keeping the path and #view hash", () => {
    expect(addressWithPresets(loc("/r/r1", "", "#view"), report, apac, { today: TODAY })).toBe("/r/r1?region=APAC#view");
    expect(addressWithPresets(loc("/s/tok"), report, apac, { today: TODAY })).toBe("/s/tok?region=APAC");
    expect(addressWithPresets(loc("/r/r1"), report, apac, { today: TODAY })).toBe("/r/r1?region=APAC");
  });

  it("drops keys for controls back at their defaults and leaves no bare '?'", () => {
    expect(addressWithPresets(loc("/r/r1", "?region=APAC&active=true", "#view"), report, defaults, { today: TODAY })).toBe("/r/r1#view");
  });

  it("drops a preset key whose value was invalid (the control stayed at its default)", () => {
    expect(addressWithPresets(loc("/s/tok", "?active=maybe"), report, defaults, { today: TODAY })).toBe("/s/tok");
  });

  it("preserves unrelated query params", () => {
    expect(addressWithPresets(loc("/r/r1", "?utm_source=mail&region=EMEA&x=1", "#view"), report, apac, { today: TODAY })).toBe(
      "/r/r1?utm_source=mail&x=1&region=APAC#view",
    );
  });

  it("normalises a #view?… address to ?…#view", () => {
    expect(addressWithPresets(loc("/r/r1", "", "#view?region=APAC&utm=1"), report, apac, { today: TODAY })).toBe(
      "/r/r1?utm=1&region=APAC#view",
    );
  });

  it("also drops extra managed keys (a control's previous URL name)", () => {
    expect(addressWithPresets(loc("/r/r1", "?area=APAC"), report, apac, { today: TODAY, managedKeys: ["area"] })).toBe("/r/r1?region=APAC");
  });

  it("matches Copy link with current filters on a view address", () => {
    const address = addressWithPresets(loc("/r/r1", "", "#view"), report, apac, { today: TODAY });
    expect(`https://studio.example.com${address}`).toBe(
      buildUrlWithPresets("https://studio.example.com/r/r1#view", report, apac, { today: TODAY }),
    );
  });

  it("reads only the #view hash query (what typing after an open #view address adds)", () => {
    expect(Array.from(viewHashPresets("#view?region=APAC").entries())).toEqual([["region", "APAC"]]);
    expect(viewHashPresets("#view").toString()).toBe("");
    expect(viewHashPresets("#gallery?region=APAC").toString()).toBe("");
  });

  it("applies presets on top of given filters, keeping cross-filters and other controls", () => {
    const xf = { dataSourceId: "ds1", sourceWidgetId: "bar1", clause: { kind: "in" as const, dimension: { fieldId: "channel" }, values: ["Web"] } };
    const current: FilterState = { ...defaults, "xf:bar1": xf, c_cb: { dataSourceId: "ds1", sourceWidgetId: "c_cb", clause: { kind: "in", dimension: { fieldId: "active" }, values: [true] } } };
    const next = filtersFromUrlPresets(report, "region=NA", { today: TODAY, base: current });
    expect(next.c_dd?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["NA"] });
    expect(next["xf:bar1"]).toEqual(xf);
    expect(next.c_cb).toEqual(current.c_cb);
    expect(current.c_dd?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] });
  });

  it("lists the URL names a report's named controls use", () => {
    expect(presetUrlNames(report)).toEqual(["region", "active"]);
  });
});
