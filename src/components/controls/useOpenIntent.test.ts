import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLiveQueryCache, setLiveQueryTransport } from "../../data/liveQuery";
import { useDataStatus } from "../../data/status";
import type { DataSource, DataWidget } from "../../document/types";
import { ControlContent } from "./ControlContent";
import { createOpenIntent, HOVER_INTENT_MS, shouldLoadControl } from "./useOpenIntent";

const bqSource: DataSource = {
  id: "ds_bq",
  name: "Orders",
  kind: "bigquery",
  fileName: "p.d.orders",
  fields: [
    { id: "order_date", sourceName: "order_date", name: "Order date", type: "date", role: "dimension", nativeType: "DATE" },
    { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
    { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64" },
  ],
  bigquery: { projectId: "p", datasetId: "d", tableId: "orders" },
};

const csvSource: DataSource = {
  id: "ds_csv",
  name: "Orders CSV",
  kind: "csv",
  fileName: "orders.csv",
  fields: bqSource.fields,
};

const sheetsSource: DataSource = {
  id: "ds_sheets",
  name: "Orders Sheet",
  kind: "sheets",
  fileName: "Orders",
  fields: bqSource.fields,
  sheet: { id: "sheet_1", published: true },
};

describe("createOpenIntent (hover >= 60ms, focus, pointerdown)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not fire when passing over a control for less than 60 ms", () => {
    const events: boolean[] = [];
    const ctrl = createOpenIntent((v) => events.push(v));

    ctrl.onPointerEnter({ pointerType: "mouse" });
    vi.advanceTimersByTime(HOVER_INTENT_MS - 1);
    expect(events).toEqual([]);

    ctrl.onPointerLeave();
    vi.advanceTimersByTime(HOVER_INTENT_MS * 2);
    expect(events).toEqual([]);
    ctrl.dispose();
  });

  it("tracks hover, focus, and press independently so pointer leave does not clear keyboard focus intent", () => {
    const events: boolean[] = [];
    const ctrl = createOpenIntent((v) => events.push(v));

    ctrl.onFocus();
    expect(events).toEqual([true]);

    ctrl.onPointerEnter({ pointerType: "mouse" });
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    ctrl.onPointerLeave();
    expect(events).toEqual([true]);

    ctrl.onBlur();
    expect(events).toEqual([true, false]);

    ctrl.onPointerEnter({ pointerType: "mouse" });
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    ctrl.onFocus();
    ctrl.onBlur();
    expect(events).toEqual([true, false, true]);
    ctrl.onPointerLeave();
    expect(events).toEqual([true, false, true, false]);
    ctrl.dispose();
  });

  it("fires after resting mouse or pen pointer for 60 ms and clears on leave", () => {
    const events: boolean[] = [];
    const ctrl = createOpenIntent((v) => events.push(v));

    ctrl.onPointerEnter({ pointerType: "mouse" });
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    expect(events).toEqual([true]);

    ctrl.onPointerLeave();
    expect(events).toEqual([true, false]);

    ctrl.onPointerEnter({ pointerType: "pen" });
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    expect(events).toEqual([true, false, true]);
    ctrl.dispose();
  });

  it("ignores touch hover and fires immediately on pointerdown and focus", () => {
    const events: boolean[] = [];
    const ctrl = createOpenIntent((v) => events.push(v));

    ctrl.onPointerEnter({ pointerType: "touch" });
    vi.advanceTimersByTime(HOVER_INTENT_MS * 5);
    expect(events).toEqual([]);

    ctrl.onPointerDown();
    expect(events).toEqual([true]);

    ctrl.onBlur();
    expect(events).toEqual([true, false]);

    ctrl.onFocus();
    expect(events).toEqual([true, false, true]);
    ctrl.dispose();
  });

  it("cancels a pending hover timer on dispose", () => {
    const events: boolean[] = [];
    const ctrl = createOpenIntent((v) => events.push(v));

    ctrl.onPointerEnter({ pointerType: "mouse" });
    ctrl.dispose();
    vi.advanceTimersByTime(HOVER_INTENT_MS * 2);
    expect(events).toEqual([]);
  });
});

describe("shouldLoadControl (live-source load-on-intent vs DuckDB eager behavior)", () => {
  it("defers dropdown, multiselect, daterange, and slider on mount for BigQuery live sources", () => {
    expect(shouldLoadControl("dropdown", bqSource, {})).toBe(false);
    expect(shouldLoadControl("multiselect", bqSource, {})).toBe(false);
    expect(shouldLoadControl("daterange", bqSource, {})).toBe(false);
    expect(shouldLoadControl("slider", bqSource, {})).toBe(false);
  });

  it("loads fixedlist on mount even for BigQuery live sources (always visible on canvas)", () => {
    expect(shouldLoadControl("fixedlist", bqSource, {})).toBe(true);
    expect(shouldLoadControl("fixedlist", csvSource, {})).toBe(true);
  });

  it("starts loading dropdown, multiselect, and daterange on intent, open, or latched activation for live sources", () => {
    for (const kind of ["dropdown", "multiselect", "daterange"] as const) {
      expect(shouldLoadControl(kind, bqSource, { intent: true })).toBe(true);
      expect(shouldLoadControl(kind, bqSource, { open: true })).toBe(true);
      expect(shouldLoadControl(kind, bqSource, { intent: false, open: false, activated: true })).toBe(true);
      expect(shouldLoadControl(kind, bqSource, { intent: false, open: false, activated: false })).toBe(false);
    }
  });

  it("loads live slider on intent and keeps it loaded once activated even after pointer leaves", () => {
    expect(shouldLoadControl("slider", bqSource, { intent: false, activated: false })).toBe(false);
    expect(shouldLoadControl("slider", bqSource, { intent: true, activated: false })).toBe(true);
    expect(shouldLoadControl("slider", bqSource, { intent: false, activated: true })).toBe(true);
  });

  it("keeps CSV and Sheets controls eager for daterange and slider, and popover-only for lists", () => {
    for (const ds of [csvSource, sheetsSource]) {
      expect(shouldLoadControl("daterange", ds, {})).toBe(true);
      expect(shouldLoadControl("slider", ds, {})).toBe(true);
      expect(shouldLoadControl("dropdown", ds, {})).toBe(false);
      expect(shouldLoadControl("dropdown", ds, { intent: true })).toBe(false);
      expect(shouldLoadControl("dropdown", ds, { open: true })).toBe(true);
      expect(shouldLoadControl("multiselect", ds, { open: true })).toBe(true);
    }
  });
});

describe("live slider initial render", () => {
  afterEach(() => {
    clearLiveQueryCache();
    setLiveQueryTransport(null);
  });

  it("renders a keyboard-focusable disabled placeholder on mount for a BigQuery slider without querying", () => {
    const start = vi.fn();
    setLiveQueryTransport({ start, poll: vi.fn() });
    useDataStatus.getState().setSource(bqSource.id, { state: "ready" });

    const sliderWidget: DataWidget = {
      id: "ctl_rev_slider",
      type: "slider",
      dataSourceId: bqSource.id,
      layout: { x: 0, y: 0, w: 8, h: 2 },
      query: { dimensions: [{ fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
      style: {},
    };

    const html = renderToStaticMarkup(createElement(ControlContent, { widget: sliderWidget, ds: bqSource }));
    expect(start).not.toHaveBeenCalled();
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('data-testid="slider-range"');
    expect(html).toContain(">…<");
    expect(html).toContain("disabled");
  });
});
