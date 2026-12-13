import { beforeEach, describe, expect, it } from "vitest";
import {
  bigQueryFailureText,
  bindBigQueryTable,
  deleteBigQueryBinding,
  fetchBigQueryPreview,
  loadBigQueryBindings,
  refreshBigQueryBinding,
  updateBigQueryBinding,
  useBigQueryBindings,
} from "./bigqueryBindings";

const jsonRes = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? undefined : { "content-type": "application/json" },
  });

const SAMPLE_BINDING = {
  freshnessSeconds: 900,
  maxBytesBilled: 10_737_418_240,
  billingProjectId: null,
  location: "US",
  revision: 1,
  lastSyncedAt: "2026-12-06T00:00:00.000Z",
  canRebind: true,
};

describe("bigqueryBindings client API", () => {
  it("calls bind, load, update, refresh, preview, and delete with expected headers and paths", async () => {
    const seen: { url: string; method: string; headers: Headers; body: unknown }[] = [];
    const deps = {
      fetch: async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url,
          method: init?.method ?? "GET",
          headers,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.endsWith("/bind")) {
          return jsonRes({
            binding: SAMPLE_BINDING,
            fields: [{ id: "region", sourceName: "region", name: "region", type: "text", role: "dimension", nativeType: "STRING" }],
            rowCount: 100,
            location: "US",
            skipped: [],
          });
        }
        if (url.endsWith("/bindings")) {
          return jsonRes({ bindings: { ds1: SAMPLE_BINDING } });
        }
        if (init?.method === "PATCH") {
          return jsonRes({ binding: { ...SAMPLE_BINDING, freshnessSeconds: 0, maxBytesBilled: null } });
        }
        if (url.endsWith("/refresh")) {
          return jsonRes({
            binding: { ...SAMPLE_BINDING, revision: 2 },
            fields: [{ id: "region", sourceName: "region", name: "region", type: "text", role: "dimension", nativeType: "STRING" }],
            rowCount: 120,
            location: "US",
            skipped: [],
          });
        }
        if (url.endsWith("/preview")) {
          return jsonRes({ columns: ["region"], rows: [["APAC"]] });
        }
        return jsonRes(null, 204);
      },
    };

    const bound = await bindBigQueryTable(deps, "rep1", {
      dataSourceId: "ds1",
      projectId: "proj",
      datasetId: "sales",
      tableId: "orders",
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error("expected bound BigQuery table");
    expect(bound.rowCount).toBe(100);

    const loaded = await loadBigQueryBindings(deps, "rep1");
    expect(loaded?.ds1?.freshnessSeconds).toBe(900);

    const updated = await updateBigQueryBinding(deps, "rep1", "ds1", { freshnessSeconds: 0, maxBytesBilled: null });
    expect(updated).toMatchObject({ ok: true, binding: { freshnessSeconds: 0, maxBytesBilled: null } });

    const refreshed = await refreshBigQueryBinding(deps, "rep1", "ds1");
    expect(refreshed).toMatchObject({ ok: true, binding: { revision: 2 }, rowCount: 120 });

    const preview = await fetchBigQueryPreview(deps, "rep1", "ds1");
    expect(preview).toEqual({ ok: true, result: { columns: ["region"], rows: [["APAC"]] } });

    await deleteBigQueryBinding(deps, "rep1", "ds1");

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /api/reports/rep1/bigquery/bind",
      "GET /api/reports/rep1/bigquery/bindings",
      "PATCH /api/reports/rep1/bigquery/bindings/ds1",
      "POST /api/reports/rep1/bigquery/bindings/ds1/refresh",
      "POST /api/reports/rep1/bigquery/bindings/ds1/preview",
      "DELETE /api/reports/rep1/bigquery/bindings/ds1",
    ]);
    for (const req of seen.filter((s) => s.method !== "GET")) {
      expect(req.headers.get("x-requested-with")).toBe("QueryCast");
    }
  });
});

describe("useBigQueryBindings store lifecycle", () => {
  beforeEach(() => {
    useBigQueryBindings.getState().reset();
  });

  it("handles set, remove, clearOwned, markAccountReplaced, and clearReconnected", () => {
    const store = useBigQueryBindings.getState();
    store.set("own", { ...SAMPLE_BINDING, canRebind: true });
    store.set("other", { ...SAMPLE_BINDING, canRebind: false, owner: "grace@example.com" });

    store.markAccountReplaced("2026-12-06T01:00:00.000Z");
    expect(useBigQueryBindings.getState().bindings.own?.failure).toEqual({
      kind: "broken",
      reason: "account_replaced",
      failedAt: "2026-12-06T01:00:00.000Z",
    });
    expect(useBigQueryBindings.getState().bindings.other?.failure).toBeUndefined();

    store.set("own", {
      ...SAMPLE_BINDING,
      canRebind: true,
      failure: { kind: "broken", reason: "credential_broken", failedAt: "2026-12-06T01:00:00.000Z" },
    });
    store.clearReconnected();
    expect(useBigQueryBindings.getState().bindings.own?.failure).toBeUndefined();

    store.clearOwned();
    expect(Object.keys(useBigQueryBindings.getState().bindings)).toEqual(["other"]);

    store.remove("other");
    expect(useBigQueryBindings.getState().bindings).toEqual({});
  });

  it("markNotEditor flags an existing binding so co-editors are offered Reconnect, and ignores unknown sources", () => {
    const store = useBigQueryBindings.getState();
    store.set("other", { ...SAMPLE_BINDING, canRebind: false, owner: "ada@example.com" });
    store.markNotEditor("other");
    store.markNotEditor("missing");
    const { bindings } = useBigQueryBindings.getState();
    expect(bindings.other?.failure).toMatchObject({ kind: "broken", reason: "not_editor" });
    expect(bindings.missing).toBeUndefined();
  });

  it("knows whether the server answered: a missing binding means unbound only once loaded", () => {
    const store = useBigQueryBindings.getState();
    store.reset();
    expect(useBigQueryBindings.getState().loaded).toBe(false);
    store.reset({});
    expect(useBigQueryBindings.getState().loaded).toBe(true);
    store.reset();
    expect(useBigQueryBindings.getState().loaded).toBe(false);
  });
});

describe("bigQueryFailureText", () => {
  const at = "2026-12-06T01:00:00.000Z";
  it("says what broke in BigQuery's terms, and who fixes it", () => {
    expect(bigQueryFailureText({ kind: "broken", reason: "not_found", failedAt: at }, { ownConnection: true })).toBe(
      "This BigQuery table or view can't be found any more. Reconnect it to run queries.",
    );
    expect(bigQueryFailureText({ kind: "broken", reason: "credential_broken", failedAt: at }, { ownConnection: true })).toBe(
      "Google connection expired. Reconnect it to run queries.",
    );
    expect(
      bigQueryFailureText({ kind: "broken", reason: "account_replaced", failedAt: at }, { ownConnection: false, owner: "grace@example.com" }),
    ).toBe("The Google account that connected this table was replaced · Ask grace@example.com to reconnect it");
    expect(bigQueryFailureText({ kind: "broken", reason: "not_editor", failedAt: at }, { ownConnection: false, owner: "grace@example.com" })).toBe(
      "The Google account that connected this table can't edit this report any more. Reconnect it with your own Google account to run queries.",
    );
  });
});
