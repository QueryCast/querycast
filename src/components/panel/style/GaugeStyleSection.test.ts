import { describe, expect, it } from "vitest";
import { parseReport } from "../../../document/serialize";
import type { WidgetStyle } from "../../../document/types";
import { applyGaugeRange, gaugeDraftOf, gaugeTargetNote, parseGaugeDraft, type GaugeDraft } from "./GaugeStyleSection";

const draft = (patch: Partial<GaugeDraft> = {}): GaugeDraft => ({ min: "", max: "", target: "", bands: [], ...patch });

describe("gaugeDraftOf", () => {
  it("shows saved numbers as text and automatic ends as empty", () => {
    expect(gaugeDraftOf({})).toEqual(draft());
    expect(gaugeDraftOf({ gaugeMin: -5, gaugeMax: 1.5, gaugeTarget: 1.2, gaugeBands: [{ to: 1, color: "negative" }] })).toEqual({
      min: "-5",
      max: "1.5",
      target: "1.2",
      bands: [{ to: "1", color: "negative" }],
    });
  });
});

describe("gauge target", () => {
  it("saves a fixed target, and an empty box removes it", () => {
    expect(parseGaugeDraft(draft({ target: " 120 " }))).toEqual({ ok: true, style: { gaugeTarget: 120 } });
    expect(parseGaugeDraft(draft({ target: "-3.5" }))).toEqual({ ok: true, style: { gaugeTarget: -3.5 } });
    const style: WidgetStyle = { gaugeTarget: 50 };
    applyGaugeRange(style, {});
    expect(style).toEqual({});
  });

  it("flags a target that is not a finite number and never saves it", () => {
    expect(parseGaugeDraft(draft({ target: "1e999" }))).toEqual({ ok: false, issue: "Target must be a number.", where: "range" });
    expect(parseGaugeDraft(draft({ target: "abc" }))).toMatchObject({ ok: false, where: "range" });
  });

  it("says which target is in effect", () => {
    expect(gaugeTargetNote("metric", true)).toMatch(/Target metric in the Data tab is used/);
    expect(gaugeTargetNote("metric", false)).toMatch(/Target metric in the Data tab is the target/);
    expect(gaugeTargetNote("fixed", true)).toMatch(/This number is the target/);
    expect(gaugeTargetNote(null, false)).toMatch(/No target/);
  });
});

describe("parseGaugeDraft", () => {
  it("leaves empty ends automatic", () => {
    expect(parseGaugeDraft(draft())).toEqual({ ok: true, style: {} });
    expect(parseGaugeDraft(draft({ max: " 200 " }))).toEqual({ ok: true, style: { gaugeMax: 200 } });
  });

  it("parses min, max and bands", () => {
    expect(
      parseGaugeDraft(draft({ min: "10", max: "100", bands: [{ to: "40", color: "negative" }, { to: "70", color: "warning" }] })),
    ).toEqual({
      ok: true,
      style: { gaugeMin: 10, gaugeMax: 100, gaugeBands: [{ to: 40, color: "negative" }, { to: 70, color: "warning" }] },
    });
  });

  it("refuses text that is not a number", () => {
    expect(parseGaugeDraft(draft({ min: "-" }))).toMatchObject({ ok: false, where: "range" });
    expect(parseGaugeDraft(draft({ max: "abc" }))).toMatchObject({ ok: false, where: "range" });
  });

  it("refuses a max at or below the min", () => {
    expect(parseGaugeDraft(draft({ min: "10", max: "10" }))).toEqual({ ok: false, issue: "Max must be above min.", where: "range" });
    expect(parseGaugeDraft(draft({ min: "10", max: "5" }))).toMatchObject({ ok: false });
  });

  it("refuses bands without an end or out of order", () => {
    expect(parseGaugeDraft(draft({ bands: [{ to: "", color: "negative" }] }))).toEqual({ ok: false, issue: "Enter where band 1 ends.", where: "bands" });
    expect(parseGaugeDraft(draft({ bands: [{ to: "50", color: "negative" }, { to: "50", color: "warning" }] }))).toEqual({
      ok: false,
      issue: "Band 2 must end above band 1.",
      where: "bands",
    });
  });

  it("only produces styles the report validator accepts", () => {
    const report = (style: WidgetStyle) => ({
      version: 3,
      id: "r",
      name: "R",
      dataSources: [],
      theme: { id: "clean", name: "Clean", background: "#fff", surface: "#fff", border: "#eee", text: "#000", mutedText: "#555", accent: "#00f", positive: "#0a0", negative: "#a00", warning: "#aa0", palette: ["#00f"], fontFamily: "sans-serif", radius: 4 },
      pages: [{ id: "p", name: "Page", widgets: [{ id: "g", type: "gauge", dataSourceId: "ds", layout: { x: 0, y: 0, w: 6, h: 7 }, query: { dimensions: [], metrics: [], filters: [], sort: [] }, style }] }],
    });
    const result = parseGaugeDraft(draft({ min: "-10", max: "90", target: "75", bands: [{ to: "0", color: "negative" }, { to: "60", color: "#00ff00" }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const style: WidgetStyle = {};
    applyGaugeRange(style, result.style);
    expect(parseReport(JSON.stringify(report(style)))).toMatchObject({ ok: true });
    expect(parseReport(JSON.stringify(report({ gaugeMin: 10, gaugeMax: 10 })))).toMatchObject({ ok: false });
  });
});

describe("applyGaugeRange", () => {
  it("sets the keys that have values and removes the rest", () => {
    const style: WidgetStyle = { gaugeMin: 5, gaugeMax: 50, gaugeBands: [{ to: 10, color: "negative" }], title: "T" };
    applyGaugeRange(style, { gaugeMax: 80 });
    expect(style).toEqual({ gaugeMax: 80, title: "T" });
  });
});
