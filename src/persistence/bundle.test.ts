import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { isUuidv7 } from "../document/uuid";
import type { DataSource, Report } from "../document/types";
import { buildBundle, bundleFileName, importBundle, isBundleFile, readBundle } from "./bundle";
import { SNAPSHOT_TYPE } from "./httpRepositories";
import { createMemoryRepositories } from "../test/memoryRepositories";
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

async function savedReport() {
  const { report, png } = reportWithData();
  for (const ds of report.dataSources) ds.snapshot = { hash: await sha256Hex(fakeParquet(ds.id)), rowCount: 3, createdAt: "2026-01-02T03:04:05.000Z" };
  const logo = new File([png as BlobPart], "logo.png", { type: "image/png" });
  const deps = {
    readSnapshot: async (ds: DataSource): Promise<File | null> => new File([fakeParquet(ds.id)], `${ds.id}.parquet`, { type: SNAPSHOT_TYPE }),
    readImage: async () => logo,
  };
  return { report, png, deps };
}

describe("export with data", () => {
  it("names the file after the report", () => {
    expect(bundleFileName("Q3 Sales!")).toBe("q3-sales.querycast.zip");
  });

  it("writes a zip with the report, a Parquet snapshot per source and the image, keeping the snapshot references", async () => {
    const { report, png, deps } = await savedReport();
    const { bytes, missing } = await buildBundle(report, deps);
    expect(missing).toEqual([]);
    expect(looksLikeZip(bytes)).toBe(true);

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

  it("leaves out data the server no longer has and says which, dropping its snapshot reference", async () => {
    const { report, deps } = await savedReport();
    const { bytes, missing } = await buildBundle(report, { ...deps, readSnapshot: async (ds) => (ds.id === "ds_b" ? null : deps.readSnapshot(ds)) });
    expect(missing).toEqual(["targets"]);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);
    expect(read.report.dataSources[1]!.snapshot).toBeUndefined();
    expect(read.files.map((f) => f.fileId).sort()).toEqual(["ds_a", "img_logo"]);
  });

  it("bundles a private sheet's snapshot", async () => {
    const { report, deps } = await savedReport();
    Object.assign(report.dataSources[0]!, { kind: "sheets", sheet: { id: "g", published: false, private: true } });
    const read = await readBundle((await buildBundle(report, deps)).bytes);
    if (!read.ok) throw new Error(read.error);
    expect(read.files.map((f) => f.fileId)).toContain("ds_a");
  });

  it("imports into a library: the report opens with its files and snapshot references", async () => {
    const { report, png, deps } = await savedReport();
    const { bytes } = await buildBundle(report, deps);
    const read = await readBundle(bytes);
    if (!read.ok) throw new Error(read.error);

    const { files, reports } = createMemoryRepositories();
    const stored = await importBundle(read, { reports, files });
    expect(stored.rev).toBe(1);
    expect(stored.report.dataSources.map((d) => d.snapshot?.rowCount)).toEqual([3, 3]);
    expect((await files.list(stored.id)).sort()).toEqual(["ds_a", "ds_b", "img_logo"]);
    expect(new Uint8Array(await (await files.get(stored.id, "ds_a"))!.arrayBuffer())).toEqual(fakeParquet("ds_a"));
    expect(new Uint8Array(await (await files.get(stored.id, "img_logo"))!.arrayBuffer())).toEqual(png);
    expect((await files.get(stored.id, "ds_a"))!.type).toBe(SNAPSHOT_TYPE);
  });

  it("gives an imported report with an older-style id a UUIDv7, and duplicates get one too", async () => {
    const { report, deps } = await savedReport();
    const read = await readBundle((await buildBundle({ ...report, id: "report_k3j4h5g6f7" }, deps)).bytes);
    if (!read.ok) throw new Error(read.error);
    const { files, reports } = createMemoryRepositories();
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
    const { report, deps } = await savedReport();
    const read = await readBundle((await buildBundle(report, deps)).bytes);
    if (!read.ok) throw new Error(read.error);
    const { files, reports } = createMemoryRepositories();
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

    const { report, deps } = await savedReport();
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
