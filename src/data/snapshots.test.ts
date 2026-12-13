import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DataSource } from "../document/types";
import { isSnapshotFile, snapshotMissing, SnapshotTooLargeError, uploadSnapshot } from "./snapshots";

const parquet = new Uint8Array(Array.from({ length: 5000 }, (_, i) => (i * 31) % 251));
const source = { id: "ds_1", name: "sales", rowCount: 3 };
const now = () => new Date("2026-11-25T10:00:00.000Z");

describe("uploadSnapshot", () => {
  it("stores the exported Parquet under the source's file id and returns the reference", async () => {
    const stored: File[] = [];
    const ref = await uploadSnapshot(source, {
      exportParquet: async () => parquet,
      store: async (file) => void stored.push(file),
      limitMb: 500,
      now,
    });
    expect(ref).toEqual({ hash: createHash("sha256").update(parquet).digest("hex"), rowCount: 3, createdAt: "2026-11-25T10:00:00.000Z" });
    expect(stored).toHaveLength(1);
    expect(isSnapshotFile(stored[0]!)).toBe(true);
    expect(new Uint8Array(await stored[0]!.arrayBuffer())).toEqual(parquet);
  });

  it("refuses a snapshot over the limit with a message naming the limit, and uploads nothing", async () => {
    const stored: File[] = [];
    const big = new Uint8Array(1_100_000);
    const attempt = uploadSnapshot(source, { exportParquet: async () => big, store: async (f) => void stored.push(f), limitMb: 1, now });
    await expect(attempt).rejects.toBeInstanceOf(SnapshotTooLargeError);
    await expect(attempt).rejects.toThrow(/1 MB/);
    await expect(attempt).rejects.toThrow(/sales/);
    expect(stored).toEqual([]);
  });

  it("has no limit to check when the server does not say", async () => {
    const ref = await uploadSnapshot(source, { exportParquet: async () => parquet, store: async () => undefined, limitMb: null, now });
    expect(ref.rowCount).toBe(3);
  });

  it("does not return a reference when the upload fails", async () => {
    await expect(
      uploadSnapshot(source, {
        exportParquet: async () => parquet,
        store: async () => {
          throw new Error("offline");
        },
        limitMb: 500,
        now,
      }),
    ).rejects.toThrow("offline");
  });
});

describe("isSnapshotFile", () => {
  it("tells a stored snapshot by its type, so a Parquet file the user adds is not taken for one", () => {
    expect(isSnapshotFile(new File(["x"], "a.parquet"))).toBe(false);
    expect(isSnapshotFile(new File(["x"], "blob", { type: "application/vnd.apache.parquet" }))).toBe(true);
    expect(isSnapshotFile(new File(["a,b"], "a.csv", { type: "text/csv" }))).toBe(false);
  });
});

describe("snapshotMissing (the save on a server)", () => {
  const csv = (id: string, extra: Partial<DataSource> = {}): DataSource => ({ id, name: id, kind: "csv", fileName: `${id}.csv`, fields: [], ...extra });
  const ref = { hash: "a".repeat(64), rowCount: 1, createdAt: "2026-11-25T10:00:00.000Z" };

  function run(sources: DataSource[], options: { loaded?: string[]; inFlight?: Record<string, Promise<void>> } = {}) {
    const snapshotted: string[] = [];
    const done = snapshotMissing(sources, {
      snapshotsEnabled: true,
      isEligible: (ds) => ds.kind === "csv" || ds.sheet?.dataCredentials === "owner",
      isLoaded: (ds) => (options.loaded ?? sources.map((s) => s.id)).includes(ds.id),
      pending: (ds) => options.inFlight?.[ds.id],
      snapshot: async (ds) => void snapshotted.push(ds.id),
    });
    return { snapshotted, done };
  }

  it("snapshots a loaded source that has no snapshot reference yet, and leaves one that has it", async () => {
    const { snapshotted, done } = run([csv("ds_new"), csv("ds_done", { snapshot: ref })]);
    await done;
    expect(snapshotted).toEqual(["ds_new"]);
  });

  it("includes an owner's-credentials private sheet and skips a viewer's one", async () => {
    const sheet = (id: string, dataCredentials: "owner" | "viewer"): DataSource => ({ id, name: id, kind: "sheets", fileName: id, fields: [], sheet: { id, private: true, dataCredentials } as DataSource["sheet"] });
    const { snapshotted, done } = run([sheet("ds_owner", "owner"), sheet("ds_viewer", "viewer")]);
    await done;
    expect(snapshotted).toEqual(["ds_owner"]);
  });

  it("skips a source whose data is not loaded, and everything when the library is not a server", async () => {
    const { snapshotted, done } = run([csv("ds_a"), csv("ds_b")], { loaded: ["ds_b"] });
    await done;
    expect(snapshotted).toEqual(["ds_b"]);
    const local: string[] = [];
    await snapshotMissing([csv("ds_c")], { snapshotsEnabled: false, isEligible: () => true, isLoaded: () => true, pending: () => undefined, snapshot: async (ds) => void local.push(ds.id) });
    expect(local).toEqual([]);
  });

  it("waits for a snapshot already being made instead of starting a second one", async () => {
    let finish!: () => void;
    const inFlight = { ds_a: new Promise<void>((resolve) => (finish = resolve)) };
    const { snapshotted, done } = run([csv("ds_a")], { inFlight });
    let settled = false;
    void done.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await done;
    expect(snapshotted).toEqual([]);
  });
});
