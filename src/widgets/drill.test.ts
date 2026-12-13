import { describe, expect, it } from "vitest";
import type { DataWidget } from "../document/types";
import { moveHierarchyLevel, syncDrill } from "./drill";

const base = (): DataWidget => ({
  id: "w",
  type: "bar",
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 4, h: 4 },
  query: { dimensions: [{ fieldId: "date", granularity: "year" }], metrics: [], filters: [], sort: [] },
  style: {},
  drill: { hierarchy: [{ fieldId: "date", granularity: "year" }, { fieldId: "date", granularity: "month" }] },
});

describe("syncDrill", () => {
  it("is a no-op while hierarchy[0] matches the dimension (keeps object identity)", () => {
    const w = base();
    const first = w.drill!.hierarchy[0];
    syncDrill(w);
    expect(w.drill!.hierarchy[0]).toBe(first);
  });
  it("follows a changed dimension", () => {
    const w = base();
    w.query.dimensions[0] = { fieldId: "region" };
    syncDrill(w);
    expect(w.drill!.hierarchy[0]).toEqual({ fieldId: "region" });
    expect(w.drill!.hierarchy).toHaveLength(2);
  });
  it("drops drill when the widget has no dimension", () => {
    const w = base();
    w.query.dimensions = [];
    syncDrill(w);
    expect(w.drill).toBeUndefined();
  });
});

describe("moveHierarchyLevel", () => {
  const levels = () => [{ fieldId: "a" }, { fieldId: "b" }, { fieldId: "c" }, { fieldId: "d" }];
  it("reorders levels below the first", () => {
    const h = levels();
    moveHierarchyLevel(h, 3, 1);
    expect(h.map((l) => l.fieldId)).toEqual(["a", "d", "b", "c"]);
  });
  it("never moves level 0 or moves onto it", () => {
    const h = levels();
    moveHierarchyLevel(h, 0, 2);
    moveHierarchyLevel(h, 2, 0);
    expect(h.map((l) => l.fieldId)).toEqual(["a", "b", "c", "d"]);
  });
});
