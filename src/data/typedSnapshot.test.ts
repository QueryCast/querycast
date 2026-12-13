import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DataSource, Field } from "../document/types";
import { SnapshotTooLargeError } from "./snapshots";
import {
  encodeTypedMeta,
  isTypedSnapshotFile,
  parseTypedMeta,
  readStoredSourceFile,
  TYPED_SNAPSHOT_FORMAT,
  type TypedMeta,
  typedSignature,
  typedSnapshotFileId,
  typedSnapshotFileName,
  uploadTypedSnapshot,
  usableTypedSnapshot,
} from "./typedSnapshot";

const field = (over: Partial<Field> = {}): Field => ({ id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension", ...over });
const fields = [field(), field({ id: "rev", sourceName: "Rev", name: "Rev", type: "number", role: "metric" })];
const hash = (c: string) => c.repeat(64);

async function source(over: Partial<DataSource> = {}, typedSig?: string): Promise<DataSource> {
  return {
    id: "ds_1",
    name: "Sales",
    kind: "csv",
    fileName: "sales.csv",
    fields,
    snapshot: { hash: hash("a"), rowCount: 3, createdAt: "2026-11-25T10:00:00.000Z", typed: { hash: hash("b"), signature: typedSig ?? (await typedSignature(fields)) } },
    ...over,
  };
}

describe("typedSignature", () => {
  it("is a sha256 of the field schema", async () => {
    expect(await typedSignature(fields)).toMatch(/^[0-9a-f]{64}$/);
    expect(await typedSignature(fields)).toBe(await typedSignature(structuredClone(fields)));
  });

  it("changes with whatever changes the typed table: type, date format, decimal separator, source column, ids", async () => {
    const base = await typedSignature(fields);
    const changed = [
      [field(), field({ id: "rev", sourceName: "Rev", type: "text" })],
      [field(), field({ id: "rev", sourceName: "Rev", type: "number", decimalSeparator: "," })],
      [field(), field({ id: "rev", sourceName: "Rev", type: "date", dateFormat: "%d/%m/%Y" })],
      [field(), field({ id: "rev", sourceName: "Revenue", type: "number" })],
      [field({ id: "area" }), field({ id: "rev", sourceName: "Rev", type: "number" })],
      [field()],
    ];
    for (const next of changed) expect(await typedSignature(next), JSON.stringify(next)).not.toBe(base);
  });

  it("ignores what does not change the table: display names, roles and calculated fields", async () => {
    const renamed = [field({ name: "Area", role: "metric" }), field({ id: "rev", sourceName: "Rev", name: "Revenue", type: "number" }), field({ id: "calc", name: "Calc", formula: "rev * 2", sourceName: "calc" })];
    expect(await typedSignature(renamed)).toBe(await typedSignature(fields));
  });
});

describe("naming", () => {
  it("stores the typed snapshot under its own file id and name, and tells it from the data snapshot", () => {
    expect(typedSnapshotFileId("ds_1")).toBe("ds_1.typed");
    expect(typedSnapshotFileName("ds_1")).toBe("ds_1.typed.parquet");
    const type = "application/vnd.apache.parquet";
    expect(isTypedSnapshotFile(new File(["x"], "ds_1.typed.parquet", { type }))).toBe(true);
    expect(isTypedSnapshotFile(new File(["x"], "ds_1.parquet", { type }))).toBe(false);
    expect(isTypedSnapshotFile(new File(["x"], "mine.typed.parquet"))).toBe(false);
  });
});

describe("typed metadata", () => {
  const meta: TypedMeta = { version: TYPED_SNAPSHOT_FORMAT, signature: hash("c"), rawHash: hash("a"), columns: ["Region", "Rev"], enums: { region: ["APAC", "it's", "", "日本"] } };

  it("round-trips, labels with quotes, empty strings and unicode included", () => {
    expect(parseTypedMeta(encodeTypedMeta(meta))).toEqual(meta);
  });

  it("refuses anything that is not metadata this version understands", () => {
    for (const bad of ["null", "{}", JSON.stringify({ ...meta, version: 99 }), JSON.stringify({ ...meta, enums: { a: [1] } }), JSON.stringify({ ...meta, columns: "x" }), JSON.stringify({ ...meta, rawHash: undefined })]) {
      expect(() => parseTypedMeta(bad), bad).toThrow();
    }
    expect(() => parseTypedMeta("not json")).toThrow();
  });
});

describe("usableTypedSnapshot", () => {
  it("is the reference when its signature matches the source's current fields", async () => {
    const ds = await source();
    expect(await usableTypedSnapshot(ds)).toEqual(ds.snapshot!.typed);
  });

  it("is null when the fields changed since it was made (a signature mismatch)", async () => {
    const ds = await source({ fields: [field(), field({ id: "rev", sourceName: "Rev", type: "text" })] });
    expect(await usableTypedSnapshot(ds)).toBeNull();
  });

  it("is null for a source with no typed snapshot, or no snapshot at all", async () => {
    const ds = await source();
    delete ds.snapshot!.typed;
    expect(await usableTypedSnapshot(ds)).toBeNull();
    expect(await usableTypedSnapshot({ fields, snapshot: undefined })).toBeNull();
  });
});

describe("readStoredSourceFile", () => {
  const file = (name: string) => new File([name], name);
  // `asked` records file ids; `hashes` records which reads went by hash, and with which hash.
  const store = (files: Record<string, File | Error | null>, asked: string[] = [], hashes: string[] = []) => {
    const read = async (fileId: string) => {
      asked.push(fileId);
      const found = files[fileId] ?? null;
      if (found instanceof Error) throw found;
      return found;
    };
    return {
      read,
      readHash: async (fileId: string, expected: { sha256: string; name: string; type: string }) => {
        hashes.push(`${fileId}@${expected.sha256[0]}:${expected.name}`);
        return read(fileId);
      },
    };
  };

  it("reads both snapshots by the hashes the report records, not just their file ids", async () => {
    const hashes: string[] = [];
    await readStoredSourceFile(await source(), store({ "ds_1.typed": file("ds_1.typed.parquet") }, [], hashes));
    expect(hashes).toEqual(["ds_1.typed@b:ds_1.typed.parquet"]);
    hashes.length = 0;
    await readStoredSourceFile(await source({}, hash("e")), store({ ds_1: file("ds_1.parquet") }, [], hashes));
    expect(hashes).toEqual(["ds_1@a:ds_1.parquet"]);
  });

  it("reads a source with no snapshot reference (a cached file) by its file id", async () => {
    const hashes: string[] = [];
    const asked: string[] = [];
    const cached = file("sales.csv");
    expect(await readStoredSourceFile({ id: "ds_1", fields, snapshot: undefined }, store({ ds_1: cached }, asked, hashes))).toBe(cached);
    expect(asked).toEqual(["ds_1"]);
    expect(hashes).toEqual([]);
  });

  it("opens the typed snapshot when it matches, and never downloads the data snapshot", async () => {
    const asked: string[] = [];
    const typed = file("ds_1.typed.parquet");
    const result = await readStoredSourceFile(await source(), store({ "ds_1.typed": typed, ds_1: file("ds_1.parquet") }, asked));
    expect(result).toBe(typed);
    expect(asked).toEqual(["ds_1.typed"]);
  });

  it("falls back to the data snapshot on a signature mismatch, without touching the typed file", async () => {
    const asked: string[] = [];
    const raw = file("ds_1.parquet");
    const ds = await source({}, hash("e"));
    expect(await readStoredSourceFile(ds, store({ "ds_1.typed": file("ds_1.typed.parquet"), ds_1: raw }, asked))).toBe(raw);
    expect(asked).toEqual(["ds_1"]);
  });

  it("falls back to the data snapshot when the typed file is gone or cannot be read", async () => {
    const raw = file("ds_1.parquet");
    expect(await readStoredSourceFile(await source(), store({ ds_1: raw }))).toBe(raw);
    expect(await readStoredSourceFile(await source(), store({ "ds_1.typed": new Error("offline"), ds_1: raw }))).toBe(raw);
  });

  it("reads the data snapshot of a report from before typed snapshots", async () => {
    const raw = file("ds_1.parquet");
    const ds = await source();
    delete ds.snapshot!.typed;
    const asked: string[] = [];
    expect(await readStoredSourceFile(ds, store({ ds_1: raw }, asked))).toBe(raw);
    expect(asked).toEqual(["ds_1"]);
  });

  it("is null when nothing is stored", async () => {
    expect(await readStoredSourceFile(await source(), store({}))).toBeNull();
  });
});

describe("uploadTypedSnapshot", () => {
  const parquet = new Uint8Array(Array.from({ length: 4000 }, (_, i) => (i * 17) % 251));

  it("stores the exported bytes under the typed file name and returns their hash", async () => {
    const stored: File[] = [];
    const result = await uploadTypedSnapshot({ id: "ds_1", name: "Sales" }, { exportParquet: async () => parquet, store: async (f) => void stored.push(f), limitMb: 500 });
    expect(result).toBe(createHash("sha256").update(parquet).digest("hex"));
    expect(stored).toHaveLength(1);
    expect(stored[0]!.name).toBe("ds_1.typed.parquet");
    expect(stored[0]!.type).toBe("application/vnd.apache.parquet");
    expect(new Uint8Array(await stored[0]!.arrayBuffer())).toEqual(parquet);
  });

  it("uploads nothing when over the server's limit", async () => {
    const stored: File[] = [];
    const attempt = uploadTypedSnapshot({ id: "ds_1", name: "Sales" }, { exportParquet: async () => new Uint8Array(1_100_000), store: async (f) => void stored.push(f), limitMb: 1 });
    await expect(attempt).rejects.toBeInstanceOf(SnapshotTooLargeError);
    expect(stored).toEqual([]);
  });

  it("returns no hash (it rejects) when the upload fails", async () => {
    const attempt = uploadTypedSnapshot(
      { id: "ds_1", name: "Sales" },
      {
        exportParquet: async () => parquet,
        store: async () => {
          throw new Error("offline");
        },
        limitMb: null,
      },
    );
    await expect(attempt).rejects.toThrow("offline");
  });
});
