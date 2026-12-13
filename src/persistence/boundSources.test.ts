import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { DataSource, Report } from "../document/types";
import { applyBoundSources, readBoundSources } from "./boundSources";

const h = (c: string) => c.repeat(64);

function reportWith(...sources: Partial<DataSource>[]): Report {
  return {
    ...createEmptyReport("Sales"),
    dataSources: sources.map((s, i) => ({ id: `ds${i + 1}`, name: `S${i + 1}`, kind: "sheets", fileName: "s", fields: [], ...s }) as DataSource),
  };
}

describe("bound sources", () => {
  it("opens a bound source from the server's snapshot, with its 'as of' time, and leaves other sources alone", () => {
    const report = reportWith(
      { snapshot: { hash: h("a"), rowCount: 2, createdAt: "2026-11-01T00:00:00.000Z" }, rowCount: 2 },
      { snapshot: { hash: h("c"), rowCount: 9, createdAt: "2026-11-02T00:00:00.000Z" } },
    );
    const out = applyBoundSources(report, { ds1: { snapshot: { hash: h("b"), rowCount: 3, asOf: "2026-11-28T10:42:00.000Z" }, refreshing: false, freshnessSeconds: 3600 } });
    expect(out.dataSources[0]).toMatchObject({ rowCount: 3, snapshot: { hash: h("b"), rowCount: 3, createdAt: "2026-11-28T10:42:00.000Z" } });
    expect(out.dataSources[1]).toBe(report.dataSources[1]);
  });

  it("does not use a typed snapshot built from other raw data", () => {
    const typed = { hash: h("t"), signature: h("s") };
    const report = reportWith({ snapshot: { hash: h("a"), rowCount: 2, createdAt: "2026-11-01T00:00:00.000Z", typed } });
    const changed = applyBoundSources(report, { ds1: { snapshot: { hash: h("b"), rowCount: 2, asOf: "2026-11-28T00:00:00.000Z" }, refreshing: false, freshnessSeconds: 3600 } });
    expect(changed.dataSources[0]!.snapshot!.typed).toBeUndefined();
    const same = applyBoundSources(report, { ds1: { snapshot: { hash: h("a"), rowCount: 2, asOf: "2026-11-28T00:00:00.000Z" }, refreshing: false, freshnessSeconds: 3600 } });
    expect(same.dataSources[0]!.snapshot!.typed).toEqual(typed);
  });

  it("keeps the report's own snapshot until the server has published one", () => {
    const report = reportWith({ snapshot: { hash: h("a"), rowCount: 2, createdAt: "2026-11-01T00:00:00.000Z" } });
    expect(applyBoundSources(report, { ds1: { snapshot: null, refreshing: true, freshnessSeconds: 3600 } })).toBe(report);
  });

  it("reads the view response defensively, including rebind owner info when present", () => {
    expect(
      readBoundSources({
        ds1: { snapshot: { hash: h("b"), rowCount: 3, asOf: "x", download: { url: "/blobs/..." } }, refreshing: true, freshnessSeconds: 900 },
        ds2: { snapshot: { hash: "../etc", rowCount: 3, asOf: "x" }, canRebind: false, owner: "ada@example.com" },
        ds3: null,
      }),
    ).toEqual({
      ds1: { snapshot: { hash: h("b"), rowCount: 3, asOf: "x" }, refreshing: true, freshnessSeconds: 900 },
      ds2: { snapshot: null, refreshing: false, freshnessSeconds: 3600, canRebind: false, owner: "ada@example.com" },
    });
    expect(readBoundSources(undefined)).toEqual({});
  });

  it("reads data freshness: an offered interval, null for manual only, otherwise the default hour", () => {
    const read = (freshnessSeconds: unknown) => readBoundSources({ ds1: { snapshot: null, refreshing: false, freshnessSeconds } }).ds1!.freshnessSeconds;
    expect(read(86_400)).toBe(86_400);
    expect(read(null)).toBeNull();
    expect(read(undefined)).toBe(3600);
    expect(read(12)).toBe(3600);
    expect(read("900")).toBe(3600);
  });
});
