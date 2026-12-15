import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataSource, Field } from "../document/types";
import { refreshDataSourceFields } from "./actions";
import { useDataStatus } from "./status";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCsvSource(id = "ds_1"): DataSource {
  return {
    id,
    name: "Sales",
    kind: "csv",
    fileName: "sales.csv",
    rowCount: 3,
    fields: [
      { id: "region", name: "Region", sourceName: "region", type: "text", role: "dimension" },
      { id: "revenue", name: "Revenue", sourceName: "revenue", type: "text", role: "dimension" },
    ],
  };
}

function makeSheetSource(id = "ds_sheet"): DataSource {
  return {
    id,
    name: "Sheet Sales",
    kind: "sheets",
    fileName: "Sheet Sales",
    rowCount: 3,
    sheet: { id: "2PACX-test", published: true },
    fields: [
      { id: "region", name: "Region", sourceName: "region", type: "text", role: "dimension" },
      { id: "revenue", name: "Revenue", sourceName: "revenue", type: "number", role: "metric" },
    ],
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  const report = createEmptyReport("Test");
  report.dataSources = [makeCsvSource("ds_1"), makeSheetSource("ds_sheet")];
  useDocumentStore.getState().loadReport(report);
  useDataStatus.setState({ sources: { ds_1: { state: "ready" }, ds_sheet: { state: "ready" } } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("refreshDataSourceFields", () => {
  it("deduplicates concurrent refreshes per source and reports changed field count", async () => {
    const d = deferred<Field[]>();
    const infer = vi.fn(() => d.promise);

    const first = refreshDataSourceFields("ds_1", { infer });
    const second = refreshDataSourceFields("ds_1", { infer });
    const third = refreshDataSourceFields("ds_1", { infer });

    expect(infer).toHaveBeenCalledTimes(1);
    expect(useDataStatus.getState().sources.ds_1?.refreshingFields).toBe(true);

    d.resolve([
      { id: "region", name: "region", sourceName: "region", type: "text", role: "dimension" },
      { id: "revenue", name: "revenue", sourceName: "revenue", type: "number", role: "metric" },
    ]);

    const outcomes = await Promise.all([first, second, third]);
    expect(outcomes).toEqual([
      { ok: true, changed: 1 },
      { ok: true, changed: 1 },
      { ok: true, changed: 1 },
    ]);
    expect(useDataStatus.getState().sources.ds_1?.refreshingFields).toBe(false);
    expect(useDataStatus.getState().sources.ds_1?.refreshFieldsResult).toEqual({ kind: "ok", changed: 1 });
    expect(useDocumentStore.getState().report.dataSources[0]!.fields[1]!.type).toBe("number");

    await vi.advanceTimersByTimeAsync(4500);
    expect(useDataStatus.getState().sources.ds_1?.refreshFieldsResult).toBeUndefined();
  });

  it("reports zero changes without recording a no-op undo step", async () => {
    const infer = vi.fn(async (): Promise<Field[]> => [
      { id: "region", name: "region", sourceName: "region", type: "text", role: "dimension" },
      { id: "revenue", name: "revenue", sourceName: "revenue", type: "text", role: "dimension" },
    ]);

    const outcome = await refreshDataSourceFields("ds_1", { infer });
    expect(outcome).toEqual({ ok: true, changed: 0 });
    expect(useDataStatus.getState().sources.ds_1?.refreshFieldsResult).toEqual({ kind: "ok", changed: 0 });
    expect(useDocumentStore.getState().history.past).toHaveLength(0);
  });

  it("surfaces errors in place and allows retrying afterwards", async () => {
    const infer = vi.fn().mockRejectedValueOnce(new Error("raw table missing"));
    const outcome = await refreshDataSourceFields("ds_1", { infer });
    expect(outcome).toEqual({ ok: false, error: "raw table missing" });
    expect(useDataStatus.getState().sources.ds_1?.refreshingFields).toBe(false);
    expect(useDataStatus.getState().sources.ds_1?.refreshFieldsResult).toEqual({
      kind: "error",
      message: "raw table missing",
    });

    // Guard is released on error, so a follow-up refresh runs.
    const retry = vi.fn(async (): Promise<Field[]> => [
      { id: "region", name: "region", sourceName: "region", type: "text", role: "dimension" },
      { id: "revenue", name: "revenue", sourceName: "revenue", type: "text", role: "dimension" },
    ]);
    expect(await refreshDataSourceFields("ds_1", { infer: retry })).toEqual({ ok: true, changed: 0 });
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
