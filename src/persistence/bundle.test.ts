import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { isUuidv7 } from "../document/uuid";
import type { DataSource, Report } from "../document/types";
import { buildBundle, bundleFileName, importBundle, isBundleFile, readBundle } from "./bundle";
import { SNAPSHOT_TYPE } from "./httpRepositories";
import { createMemoryStore } from "./kvStore";
import { createLocalFileRepository, type FileRecord } from "./localFiles";
import { createLocalReportRepository, type StoredReportRecord } from "./localReports";
import { sha256Hex } from "./sha256";
import { looksLikeZip, readZip, writeZip } from "./zip";

const bytesOf = (size: number, seed: number) => new Uint8Array(size).map((_, i) => (i * 37 + seed * 13) & 0xff);
const csvSource = (id: string, name: string, extra: Partial<DataSource> = {}): DataSource => ({
  id,
  name,
  kind: "csv",
  fileName: `${name}.csv`,
  rowCount: 3,
  fields: [],
  ...extra,
});

function setup() {
  const files = createLocalFileRepository(createMemoryStore<FileRecord>());
  const reports = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
  return { files, reports };
}

function reportWithData(): { report: Report; png: Uint8Array } {
  const report = createEmptyReport("Sales");
  report.dataSources = [csvSource("ds_a", "orders"), csvSource("ds_b", "targets")];
  report.pages[0]!.widgets.push({
    id: "w_img",
    kind: "image",
    layout: { x: 0, y: 0, w: 4, h: 3 },
    image: { fileId: "img_logo", fit: "fit", alt: "Logo" },
  });
  return { report, png: bytesOf(500, 5) };
}

const fakeParquet = (id: string) => new TextEncoder().encode(`PAR1 ${id} PAR1`);

function staticApp() {
  const { report, png } = reportWithData();
  const cached: Record<string, File> = {
    ds_a: new File(["a,b\n1,2\n"], "orders.csv", { type: "text/csv" }),
    ds_b: new File(["x,y\n3,4\n"], "targets.csv", { type: "text/csv" }),
    img_logo: new File([png as BlobPart], "logo.png", { type: "image/png" }),
  };
  const exported: string[] = [];
  const deps = {
    readFile: async (fileId: string) => cached[fileId] ?? null,
    exportParquet: async (ds: DataSource) => {
      exported.push(ds.id);
      return fakeParquet(ds.id);
    },
    now: () => new Date("2026-01-02T03:04:05Z"),
  };
  return { report, png, deps, exported };
}

describe("export with data", () => {
  it("names the file after the report", () => {
    expect(bundleFileName("Q3 Sales!")).toBe("q3-sales.querycast.zip");
  });

  it("writes a zip with the report, a Parquet snapshot per CSV and the image, and records the snapshot references", async () => {
    const { report, png, deps, exported } = staticApp();
    const { bytes, missing } = await buildBundle(report, deps);
    expect(missing).toEqual([]);
    expect(looksLikeZip(bytes)).toBe(true);
    expect(exported.sort()).toEqual(["ds_a", "ds_b"]);

    const names = (await readZip(bytes)).map((e) => e.name).sort();
    expect(names).toEqual(["data/ds_a.parquet", "data/ds_b.parquet", "images/img_logo.png", "manifest.json", "report.json"]);

    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);
    const [a] = read.report.dataSources;
    expect(a!.snapshot).toEqual({ hash: await sha256Hex(fakeParquet("ds_a")), rowCount: 3, createdAt: "2026-01-02T03:04:05.000Z" });
    const byId = new Map(read.files.map((f) => [f.fileId, f.file]));
    expect(byId.get("ds_a")!.type).toBe(SNAPSHOT_TYPE);
    expect(new Uint8Array(await byId.get("img_logo")!.arrayBuffer())).toEqual(png);
    expect(byId.get("img_logo")!.type).toBe("image/png");
    expect(JSON.stringify(read.report)).not.toContain("data:image");
  });

  it("uses a cached Parquet snapshot as it is, without asking the engine", async () => {
    const { report, deps, exported } = staticApp();
    const parquet = fakeParquet("from-server");
    const wrapped = {
      ...deps,
      readFile: async (id: string) => (id === "ds_a" ? new File([parquet as BlobPart], "ds_a.parquet", { type: SNAPSHOT_TYPE }) : deps.readFile(id)),
    };
    report.dataSources[0]!.snapshot = { hash: await sha256Hex(parquet), rowCount: 3, createdAt: "2025-05-05T00:00:00.000Z" };
    const { bytes } = await buildBundle(report, wrapped);
    expect(exported).toEqual(["ds_b"]);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);
    expect(read.report.dataSources[0]!.snapshot!.createdAt).toBe("2025-05-05T00:00:00.000Z"); // unchanged bytes keep their reference
  });

  it("leaves the typed snapshot out: a bundle's reference names only bytes the bundle carries", async () => {
    const { report, deps } = staticApp();
    const parquet = fakeParquet("from-server");
    const wrapped = {
      ...deps,
      readFile: async (id: string) => (id === "ds_a" ? new File([parquet as BlobPart], "ds_a.parquet", { type: SNAPSHOT_TYPE }) : deps.readFile(id)),
    };
    report.dataSources[0]!.snapshot = {
      hash: await sha256Hex(parquet),
      rowCount: 3,
      createdAt: "2025-05-05T00:00:00.000Z",
      typed: { hash: "c".repeat(64), signature: "d".repeat(64) },
    };
    const { bytes } = await buildBundle(report, wrapped);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);
    expect(read.report.dataSources[0]!.snapshot).toEqual({ hash: await sha256Hex(parquet), rowCount: 3, createdAt: "2025-05-05T00:00:00.000Z" });
    expect(read.files.map((f) => f.fileId)).not.toContain("ds_a.typed");
  });

  it("leaves out data it cannot produce and says which, dropping any stale snapshot reference", async () => {
    const { report, deps } = staticApp();
    report.dataSources[1]!.snapshot = { hash: "f".repeat(64), rowCount: 3, createdAt: "2025-05-05T00:00:00.000Z" };
    const { bytes, missing } = await buildBundle(report, { ...deps, exportParquet: async (ds) => (ds.id === "ds_b" ? null : fakeParquet(ds.id)) });
    expect(missing).toEqual(["targets"]);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);
    expect(read.report.dataSources[1]!.snapshot).toBeUndefined();
    expect(read.files.map((f) => f.fileId).sort()).toEqual(["ds_a", "img_logo"]);
  });

  it("does not bundle Google Sheets sources: they are fetched live", async () => {
    const { report, deps, exported } = staticApp();
    report.dataSources.push(csvSource("ds_sheet", "live", { kind: "sheets", sheet: { id: "abc", published: true } }));
    const { missing } = await buildBundle(report, deps);
    expect(missing).toEqual([]);
    expect(exported).not.toContain("ds_sheet");
  });

  it("bundles an owner's-credentials private sheet's snapshot, keeping its reference, and never a viewer's private sheet", async () => {
    const { report, deps, exported } = staticApp();
    const ownerBytes = fakeParquet("ds_owner");
    const ownerHash = await sha256Hex(ownerBytes);
    const sheet = (id: string, dataCredentials: "owner" | "viewer") => csvSource(id, id, { kind: "sheets", sheet: { id: `g_${id}`, published: false, private: true, dataCredentials } });
    report.dataSources.push(
      { ...sheet("ds_owner", "owner"), snapshot: { hash: ownerHash, rowCount: 9, createdAt: "2025-05-05T00:00:00.000Z" } },
      sheet("ds_viewer", "viewer"),
    );
    const stored = { ds_owner: new File([ownerBytes as BlobPart], "ds_owner.parquet", { type: SNAPSHOT_TYPE }), ds_viewer: new File(["secret\n1\n"], "v.csv", { type: "text/csv" }) };
    const readFile = async (fileId: string) => (stored as Record<string, File>)[fileId] ?? (await deps.readFile(fileId));

    const { bytes, missing } = await buildBundle(report, { ...deps, readFile });
    expect(missing).toEqual([]);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);
    expect(read.files.map((f) => f.fileId).sort()).toEqual(["ds_a", "ds_b", "ds_owner", "img_logo"]);
    expect(new Uint8Array(await read.files.find((f) => f.fileId === "ds_owner")!.file.arrayBuffer())).toEqual(ownerBytes);
    expect(read.report.dataSources.find((d) => d.id === "ds_owner")!.snapshot).toEqual({ hash: ownerHash, rowCount: 9, createdAt: "2025-05-05T00:00:00.000Z" });
    expect(read.report.dataSources.find((d) => d.id === "ds_viewer")!.snapshot).toBeUndefined();
    expect(exported).not.toContain("ds_viewer");

    const { files, reports } = setup();
    const imported = await importBundle(read, { reports, files });
    expect(await files.list(imported.id)).toContain("ds_owner");
    expect(await files.list(imported.id)).not.toContain("ds_viewer");
  });

  it("imports into a library: the report opens with its files and snapshot references", async () => {
    const { report, png, deps } = staticApp();
    const { bytes } = await buildBundle(report, deps);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);

    const { files, reports } = setup();
    const stored = await importBundle(read, { reports, files });
    expect(stored.rev).toBe(1);
    expect(stored.report.dataSources.map((d) => d.snapshot?.rowCount)).toEqual([3, 3]);
    expect((await files.list(stored.id)).sort()).toEqual(["ds_a", "ds_b", "img_logo"]);
    expect(new Uint8Array(await (await files.get(stored.id, "ds_a"))!.arrayBuffer())).toEqual(fakeParquet("ds_a"));
    expect(new Uint8Array(await (await files.get(stored.id, "img_logo"))!.arrayBuffer())).toEqual(png);
    expect((await files.get(stored.id, "ds_a"))!.type).toBe(SNAPSHOT_TYPE);
  });

  it("gives an imported report with an older-style id a UUIDv7, and duplicates get one too", async () => {
    const { report, deps } = staticApp();
    const read = await readBundle((await buildBundle({ ...report, id: "report_k3j4h5g6f7" }, deps)).bytes);
    if (!read.ok) throw new Error(read.error);
    const { files, reports } = setup();
    const stored = await importBundle(read, { reports, files });
    expect(isUuidv7(stored.id)).toBe(true);
    expect(stored.report.id).toBe(stored.id);
    const copy = await reports.duplicate(stored.id);
    expect(isUuidv7(copy!.id)).toBe(true);
    const legacy = await reports.create({ ...createEmptyReport("Old"), id: "report_legacy1234" });
    expect(legacy.id).toBe("report_legacy1234");
    expect((await reports.get("report_legacy1234"))?.name).toBe("Old");
  });

  it("importing the same bundle again makes a second report (fresh id) with its own files", async () => {
    const { report, deps } = staticApp();
    const read = await readBundle((await buildBundle(report, deps)).bytes);
    if (!read.ok) throw new Error(read.error);
    const { files, reports } = setup();
    const first = await importBundle(read, { reports, files });
    const second = await importBundle(read, { reports, files });
    expect(second.id).not.toBe(first.id);
    expect((await files.list(second.id)).sort()).toEqual(["ds_a", "ds_b", "img_logo"]);
  });

  it("refuses files that are not a bundle, are damaged, or whose data does not match its checksum", async () => {
    const notZip = await readBundle(new TextEncoder().encode("{}"));
    expect(notZip).toMatchObject({ ok: false });
    const empty = await readBundle(writeZip([{ name: "x.txt", data: new Uint8Array(1) }]));
    expect(empty).toMatchObject({ ok: false, error: expect.stringMatching(/bundle/i) });

    const { report, deps } = staticApp();
    const { bytes } = await buildBundle(report, deps);
    const entries = await readZip(bytes);
    const tampered = writeZip(entries.map((e) => (e.name === "data/ds_a.parquet" ? { ...e, data: fakeParquet("evil") } : e)));
    expect(await readBundle(tampered)).toMatchObject({ ok: false, error: expect.stringMatching(/ds_a|checksum|changed/i) });
  });

  it("recognises bundles by name or by content", () => {
    expect(isBundleFile(new File([""], "x.querycast.zip"))).toBe(true);
    expect(isBundleFile(new File([""], "x.zip"))).toBe(true);
    expect(isBundleFile(new File([""], "x.querycast.json"))).toBe(false);
  });
});
