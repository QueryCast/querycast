import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindLiveTable,
  deleteLiveBinding,
  fetchLivePreview,
  loadLiveBindings,
  loadLiveBindingsFor,
  refreshLiveBinding,
  updateLiveBinding,
  useLiveBindings,
  type LiveBindingState,
} from "./liveBindings";

const jsonRes = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? undefined : { "content-type": "application/json" },
  });

const SAMPLE_BINDING: LiveBindingState = {
  connector: "bigquery",
  freshnessSeconds: 900,
  details: { maxBytesBilled: 10_737_418_240, billingProjectId: null, location: "US" },
  revision: 1,
  lastSyncedAt: "2026-12-06T00:00:00.000Z",
  canRebind: true,
};

describe("live bindings client API", () => {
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
        if (init?.method === "POST" && url.endsWith("/live-bindings")) {
          return jsonRes({
            binding: SAMPLE_BINDING,
            fields: [{ id: "region", sourceName: "region", name: "region", type: "text", role: "dimension", nativeType: "STRING" }],
            rowCount: 100,
            skipped: [],
          });
        }
        if (url.endsWith("/live-bindings")) {
          return jsonRes({ bindings: { ds1: SAMPLE_BINDING } });
        }
        if (init?.method === "PATCH") {
          return jsonRes({ binding: { ...SAMPLE_BINDING, freshnessSeconds: 0, details: { maxBytesBilled: null } } });
        }
        if (url.endsWith("/refresh")) {
          return jsonRes({
            binding: { ...SAMPLE_BINDING, revision: 2 },
            fields: [{ id: "region", sourceName: "region", name: "region", type: "text", role: "dimension", nativeType: "STRING" }],
            rowCount: 120,
            skipped: [],
          });
        }
        if (url.endsWith("/preview")) {
          return jsonRes({ columns: ["region"], rows: [["APAC"]] });
        }
        return jsonRes(null, 204);
      },
    };

    const bound = await bindLiveTable(deps, "rep1", {
      connector: "bigquery",
      dataSourceId: "ds1",
      table: { projectId: "proj", datasetId: "sales", tableId: "orders" },
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error("expected a bound table");
    expect(bound.rowCount).toBe(100);

    const loaded = await loadLiveBindings(deps, "rep1");
    expect(loaded?.ds1?.freshnessSeconds).toBe(900);

    const updated = await updateLiveBinding(deps, "rep1", "ds1", { freshnessSeconds: 0, maxBytesBilled: null });
    expect(updated).toMatchObject({ ok: true, binding: { freshnessSeconds: 0, details: { maxBytesBilled: null } } });

    const refreshed = await refreshLiveBinding(deps, "rep1", "ds1");
    expect(refreshed).toMatchObject({ ok: true, binding: { revision: 2 }, rowCount: 120 });

    const preview = await fetchLivePreview(deps, "rep1", "ds1");
    expect(preview).toEqual({ ok: true, result: { columns: ["region"], rows: [["APAC"]] } });

    await deleteLiveBinding(deps, "rep1", "ds1");

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /api/reports/rep1/live-bindings",
      "GET /api/reports/rep1/live-bindings",
      "PATCH /api/reports/rep1/live-bindings/ds1",
      "POST /api/reports/rep1/live-bindings/ds1/refresh",
      "POST /api/reports/rep1/live-bindings/ds1/preview",
      "DELETE /api/reports/rep1/live-bindings/ds1",
    ]);
    expect(seen[0]!.body).toEqual({ connector: "bigquery", dataSourceId: "ds1", projectId: "proj", datasetId: "sales", tableId: "orders" });
    for (const req of seen.filter((s) => s.method !== "GET")) {
      expect(req.headers.get("x-requested-with")).toBe("QueryCast");
    }
  });
});

describe("useLiveBindings store lifecycle", () => {
  beforeEach(() => {
    useLiveBindings.getState().reset();
  });

  it("changes only the named connector's own bindings when its account is replaced, reconnected or disconnected", () => {
    const store = useLiveBindings.getState();
    store.set("own", { ...SAMPLE_BINDING, canRebind: true });
    store.set("other", { ...SAMPLE_BINDING, canRebind: false, owner: "grace@example.com" });
    const postgres: LiveBindingState = {
      ...SAMPLE_BINDING,
      connector: "postgres",
      failure: { kind: "broken", reason: "credential_broken", failedAt: null },
    };
    store.set("postgres", postgres);

    store.markAccountReplaced("bigquery", "2026-12-06T01:00:00.000Z");
    expect(useLiveBindings.getState().bindings.own?.failure).toEqual({
      kind: "broken",
      reason: "account_replaced",
      failedAt: "2026-12-06T01:00:00.000Z",
    });
    expect(useLiveBindings.getState().bindings.other?.failure).toBeUndefined();

    store.set("own", {
      ...SAMPLE_BINDING,
      canRebind: true,
      failure: { kind: "broken", reason: "credential_broken", failedAt: "2026-12-06T01:00:00.000Z" },
    });
    store.clearReconnected("bigquery");
    expect(useLiveBindings.getState().bindings.own?.failure).toBeUndefined();

    store.clearOwned("bigquery");
    expect(Object.keys(useLiveBindings.getState().bindings)).toEqual(["other", "postgres"]);
    expect(useLiveBindings.getState().bindings.postgres).toEqual(postgres);

    store.remove("other");
    expect(Object.keys(useLiveBindings.getState().bindings)).toEqual(["postgres"]);
  });

  it("markNotEditor flags an existing binding so co-editors are offered Reconnect, and ignores unknown sources", () => {
    const store = useLiveBindings.getState();
    store.set("other", { ...SAMPLE_BINDING, canRebind: false, owner: "ada@example.com" });
    store.markNotEditor("other");
    store.markNotEditor("missing");
    const { bindings } = useLiveBindings.getState();
    expect(bindings.other?.failure).toMatchObject({ kind: "broken", reason: "not_editor" });
    expect(bindings.missing).toBeUndefined();
  });

  it("keeps a source connected while the report's bindings were loading", async () => {
    let answer!: (res: Response) => void;
    const pending = new Promise<Response>((resolve) => (answer = resolve));
    const report = { id: "rep1", dataSources: [{ kind: "postgres" as const }] };
    loadLiveBindingsFor({ fetch: () => pending }, report, () => true);
    useLiveBindings.getState().set("added", SAMPLE_BINDING);
    answer(jsonRes({ bindings: { ds1: SAMPLE_BINDING } }));
    await vi.waitFor(() => expect(useLiveBindings.getState().loaded).toBe(true));
    expect(Object.keys(useLiveBindings.getState().bindings).sort()).toEqual(["added", "ds1"]);
  });

  it("knows whether the server answered: a missing binding means unbound only once loaded", () => {
    const store = useLiveBindings.getState();
    store.reset();
    expect(useLiveBindings.getState().loaded).toBe(false);
    store.reset({});
    expect(useLiveBindings.getState().loaded).toBe(true);
    store.reset();
    expect(useLiveBindings.getState().loaded).toBe(false);
  });
});
