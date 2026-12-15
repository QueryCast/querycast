import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import type { DataSource } from "../../src/document/types";
import { buildBundle, importBundle, readBundle } from "../../src/persistence/bundle";
import { startTestServer, type TestServer } from "../test/harness";

const hashOf = async (file: File) => createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex");
const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

const csv = (id: string, name: string): DataSource => ({ id, name, kind: "csv", fileName: `${name}.csv`, rowCount: 2, fields: [] });
const parquetFor = (id: string) => new TextEncoder().encode(`PAR1-${id}-PAR1`);

async function makeBundle() {
  const report = createEmptyReport("Moving day");
  report.dataSources = [csv("ds_orders", "orders"), csv("ds_targets", "targets")];
  report.pages[0]!.widgets.push({ id: "w_img", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { fileId: "img_logo", fit: "fit", alt: "" } });
  for (const ds of report.dataSources) ds.snapshot = { hash: await hashOf(new File([parquetFor(ds.id)], ds.id)), rowCount: 2, createdAt: "2026-01-01T00:00:00Z" };
  const logo = new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], "logo.png", { type: "image/png" });
  const { bytes } = await buildBundle(report, {
    readSnapshot: async (ds) => new File([parquetFor(ds.id)], `${ds.id}.parquet`),
    readImage: async () => logo,
  });
  const read = await readBundle(bytes);
  if (!read.ok) throw new Error(read.error);
  return read;
}

describe("importing an export bundle on a server", () => {
  it("opens the report with its snapshots and image, and uploads each blob once", async () => {
    const server = await startTestServer();
    open.push(server);
    const bundle = await makeBundle();

    const first = await importBundle(bundle, { reports: server.reports, files: server.files });
    expect((await server.files.list(first.id)).sort()).toEqual(["ds_orders", "ds_targets", "img_logo"]);
    const stored = await server.reports.get(first.id);
    expect(stored!.report.dataSources.map((d) => d.snapshot?.hash)).toEqual(bundle.report.dataSources.map((d) => d.snapshot!.hash));
    const parquet = await server.files.get(first.id, "ds_orders");
    expect(new Uint8Array(await parquet!.arrayBuffer())).toEqual(parquetFor("ds_orders"));
    expect(parquet!.type).toBe("application/vnd.apache.parquet");

    const blobsAfterFirst = await server.blobs.list();
    expect(blobsAfterFirst).toHaveLength(3);

    // The same bundle again is a second report that shares the first one's blobs.
    const second = await importBundle(bundle, { reports: server.reports, files: server.files });
    expect(second.id).not.toBe(first.id);
    expect(await server.blobs.list()).toHaveLength(3);
    expect((await server.files.list(second.id)).sort()).toEqual(["ds_orders", "ds_targets", "img_logo"]);
    const rows = await server.database.db.selectFrom("blobs").select("sha256").execute();
    expect(rows).toHaveLength(3);
  });
});
