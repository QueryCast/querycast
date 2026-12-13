import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { expectInDataPanel, openDataPanel } from "../sampleCsv";

const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);
const blobDir = join(tmpdir(), `querycast-e2e-${serverPort}`, "blobs");
const csv = (rows: string) => ({ name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(`region,revenue\n${rows}`) });
const small = csv("APAC,10\nEMEA,20\nAmericas,30\n");

type Typed = { hash: string; signature: string };
type StoredReport = { rev: number; report: { dataSources: { id: string; snapshot?: { hash: string; rowCount: number; createdAt: string; typed?: Typed } }[] } };

async function newReport(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  return decodeURIComponent(new URL(page.url()).pathname.slice(3));
}

async function attach(page: Page, file: Parameters<ReturnType<Page["locator"]>["setInputFiles"]>[0], timeout = 15_000) {
  await page.getByLabel("Choose CSV files").setInputFiles(file);
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible({ timeout });
  await page.getByRole("button", { name: "Close", exact: true }).click();
}

const stored = async (request: APIRequestContext, id: string) => (await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as StoredReport;

async function snapshotOf(request: APIRequestContext, id: string) {
  let snapshot: StoredReport["report"]["dataSources"][number]["snapshot"];
  await expect.poll(async () => (snapshot = (await stored(request, id)).report.dataSources[0]?.snapshot), { timeout: 90_000 }).toBeTruthy();
  return snapshot!;
}

async function typedOf(request: APIRequestContext, id: string, timeout = 90_000) {
  let typed: Typed | undefined;
  await expect.poll(async () => (typed = (await stored(request, id)).report.dataSources[0]?.snapshot?.typed), { timeout }).toBeTruthy();
  return typed!;
}

function trackDownloads(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "GET" && /\/blobs\/[^?]+/.test(req.url())) urls.push(req.url());
  });
  return urls;
}
const downloaded = (urls: string[], hash: string) => urls.some((url) => url.includes(hash));

async function freshPage(browser: Browser, baseURL: string) {
  const context = await browser.newContext({ baseURL });
  return { page: await context.newPage(), close: () => context.close() };
}

// "oops" is the first row, so it is in the data editor's 20-row preview.
const withBadValue = csv(`APAC,oops\n${Array.from({ length: 30 }, (_, i) => `${["APAC", "EMEA", "Americas"][i % 3]},${i + 1}`).join("\n")}\n`);

test("saving a CSV stores Parquet + typed snapshots, deduplicates blobs, and opens in a fresh browser without downloading raw data", async ({ page, browser, request }, info) => {
  const uniqueRows = `APAC,oops\n${Array.from({ length: 30 }, (_, i) => `${["APAC", "EMEA", "Americas"][i % 3]},${i + 1 + (Date.now() % 1000)}`).join("\n")}\n`;
  const id = await newReport(page);
  await attach(page, csv(uniqueRows));
  const snapshot = await snapshotOf(request, id);
  const typed = await typedOf(request, id);
  expect(snapshot).toMatchObject({ rowCount: 31, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(typed).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), signature: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(typed.hash).not.toBe(snapshot.hash);

  const dsId = (await stored(request, id)).report.dataSources[0]!.id;
  const meta = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files/${dsId}`)).json()) as {
    type: string;
    sha256: string;
    download: { url: string };
  };
  expect(meta).toMatchObject({ type: "application/vnd.apache.parquet", sha256: snapshot.hash });
  expect(meta.download.url).toMatch(/^\/blobs\/.+\?.*sig=/);
  const bytes = Buffer.from(await (await request.get(meta.download.url)).body());
  expect(bytes.subarray(0, 4).toString()).toBe("PAR1");
  expect(existsSync(join(blobDir, readdirSync(blobDir)[0]!, snapshot.hash))).toBe(true);

  const typedMeta = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files/${dsId}.typed`)).json()) as { type: string; sha256: string; name: string };
  expect(typedMeta).toMatchObject({ type: "application/vnd.apache.parquet", sha256: typed.hash, name: `${dsId}.typed.parquet` });

  const second = await newReport(page);
  await attach(page, csv(uniqueRows));
  const secondSnap = await snapshotOf(request, second);
  expect(secondSnap.hash).toBe(snapshot.hash);
  const stores = readdirSync(blobDir).map((workspace) => readdirSync(join(blobDir, workspace)).filter((name) => name === snapshot.hash).length);
  expect(stores.reduce((sum, n) => sum + n, 0)).toBe(1);

  const other = await freshPage(browser, info.project.use.baseURL!);
  const downloads = trackDownloads(other.page);
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expect((await openDataPanel(other.page)).getByRole("button", { name: "sales", exact: true })).toBeVisible();
  await expectInDataPanel(other.page, "31 rows");
  await expect(other.page.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
  await expect(other.page.getByText("needs its data file")).toHaveCount(0);
  await expect.poll(() => downloaded(downloads, typed.hash)).toBe(true);
  expect(downloaded(downloads, snapshot.hash)).toBe(false);

  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => downloaded(downloads, snapshot.hash), { timeout: 30_000 }).toBe(true);
  await other.close();
});

test("a save snapshots a source whose snapshot could not be stored when the file was attached", async ({ page, request }) => {
  const id = await newReport(page);
  const failed = page.waitForEvent("requestfailed", (req) => req.url().includes("/api/blobs/uploads"));
  await page.route("**/api/blobs/uploads", (route) => route.abort("connectionrefused"));
  await attach(page, small);
  await failed;
  expect((await stored(request, id)).report.dataSources[0]?.snapshot).toBeUndefined();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.getByLabel("Report name").fill(`Snapshot on save ${Date.now()}`);
  await page.getByLabel("Report name").blur();
  const snapshot = await snapshotOf(request, id);
  expect(snapshot).toMatchObject({ rowCount: 3, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const dsId = (await stored(request, id)).report.dataSources[0]!.id;
  const files = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files`)).json()) as string[];
  expect(files).toContain(dsId);
  expect(files.filter((file) => file !== dsId && file !== `${dsId}.typed`)).toEqual([]);
});

test("an oversized snapshot shows the limit and is not uploaded", async ({ page, request }) => {
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { server: true, auth: "none", maxSnapshotMb: 0.0001 } }),
  );
  const uploads: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/blobs/uploads") || req.url().includes("/blobs/")) uploads.push(req.url());
  });
  const id = await newReport(page);
  await attach(page, csv("APAC,1\nEMEA,2\n"));

  await expect(page.getByRole("status").filter({ hasText: "0.0001 MB limit" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "attach the file themselves" })).toBeVisible();
  expect(uploads).toEqual([]);
  expect((await stored(request, id)).report.dataSources[0]?.snapshot).toBeUndefined();
  expect(await (await request.get(`/api/reports/${encodeURIComponent(id)}/files`)).json()).toEqual([]);
});

test("changing a field's type from a report opened from its typed snapshot rebuilds from the data snapshot and replaces the typed one", async ({ page, browser, request }, info) => {
  const id = await newReport(page);
  await attach(page, withBadValue); // the one "oops" makes Revenue text
  const first = await typedOf(request, id);
  const rawHash = (await snapshotOf(request, id)).hash;

  const other = await freshPage(browser, info.project.use.baseURL!);
  const downloads = trackDownloads(other.page);
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "31 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "oops" })).toBeVisible({ timeout: 30_000 });
  await other.page.getByLabel("Type for Revenue").selectOption("number");
  await expect(other.page.getByText("1 value could not be parsed")).toBeVisible({ timeout: 30_000 });
  await expect(other.page.getByRole("cell", { name: "oops" })).toHaveCount(0);
  expect(downloaded(downloads, rawHash)).toBe(true);

  await expect.poll(async () => (await stored(request, id)).report.dataSources[0]?.snapshot?.typed?.signature, { timeout: 60_000 }).not.toBe(first.signature);
  const second = await typedOf(request, id);
  expect(second.hash).not.toBe(first.hash);
  expect((await snapshotOf(request, id)).hash).toBe(rawHash);
  await other.close();

  const third = await freshPage(browser, info.project.use.baseURL!);
  const reopened = trackDownloads(third.page);
  await third.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(third.page, "31 rows");
  await expect.poll(() => downloaded(reopened, second.hash)).toBe(true);
  await (await openDataPanel(third.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(third.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await expect(third.page.getByText("1 value could not be parsed")).toBeVisible({ timeout: 30_000 });
  await expect(third.page.getByRole("cell", { name: "oops" })).toHaveCount(0);
  await third.close();
});

test("a typed snapshot that cannot be read falls back to the data snapshot and is replaced on the next save", async ({ page, browser, request }, info) => {
  const id = await newReport(page);
  await attach(page, small);
  const snapshot = await snapshotOf(request, id);
  const typed = await typedOf(request, id);

  const garbage = Buffer.from(`not parquet ${Date.now()}`);
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(garbage).digest("hex");
  const asked = (await (await request.post("/api/blobs/uploads", { data: { sha256: hash, size: garbage.length } })).json()) as { exists: boolean; url: string; method: string; headers: Record<string, string> };
  if (!asked.exists) expect((await request.fetch(asked.url, { method: asked.method, headers: asked.headers, data: garbage })).ok()).toBe(true);
  const current = await stored(request, id);
  const dsId = current.report.dataSources[0]!.id;
  const registered = await request.put(`/api/reports/${encodeURIComponent(id)}/files/${dsId}.typed`, {
    headers: { "content-type": "application/json" },
    data: { sha256: hash, name: `${dsId}.typed.parquet`, type: "application/vnd.apache.parquet" },
  });
  expect(registered.ok()).toBe(true);
  current.report.dataSources[0]!.snapshot!.typed = { hash, signature: typed.signature };
  const saved = await request.put(`/api/reports/${encodeURIComponent(id)}?baseRev=${current.rev}`, { headers: { "content-type": "application/json" }, data: JSON.stringify({ ...current.report, id }) });
  expect(saved.ok()).toBe(true);

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "3 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await expect(other.page.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
  expect((await stored(request, id)).report.dataSources[0]!.snapshot!.hash).toBe(snapshot.hash);

  await other.page.getByLabel("Report name").fill(`Typed repaired ${Date.now()}`);
  await other.page.getByLabel("Report name").blur();
  await expect.poll(async () => (await stored(request, id)).report.dataSources[0]?.snapshot?.typed?.hash, { timeout: 60_000 }).not.toBe(hash);
  await other.close();
});

test("a report from before typed snapshots opens from its data snapshot and gets a typed one on its first save", async ({ page, browser, request }, info) => {
  const id = await newReport(page);
  await attach(page, small);
  const snapshot = await snapshotOf(request, id);
  await typedOf(request, id);
  const current = await stored(request, id);
  delete current.report.dataSources[0]!.snapshot!.typed;
  const saved = await request.put(`/api/reports/${encodeURIComponent(id)}?baseRev=${current.rev}`, { headers: { "content-type": "application/json" }, data: JSON.stringify({ ...current.report, id }) });
  expect(saved.ok()).toBe(true);

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.clock.install();
  const downloads = trackDownloads(other.page);
  const writes: { method: string; url: string; body: string | null }[] = [];
  other.page.on("request", (req) => {
    const method = req.method();
    if (
      (method === "POST" && req.url().includes("/api/blobs/uploads")) ||
      (method === "PUT" && req.url().includes(`/api/reports/${encodeURIComponent(id)}`))
    ) {
      writes.push({ method, url: req.url(), body: req.postData() });
    }
  });
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "3 rows");
  await expect.poll(() => downloaded(downloads, snapshot.hash)).toBe(true);
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await other.page.getByRole("button", { name: "Close", exact: true }).click();
  await other.page.clock.fastForward(1200);

  const nextName = `Typed upgrade ${Date.now()}`;
  await other.page.getByLabel("Report name").fill(nextName);
  await other.page.getByLabel("Report name").blur();
  await typedOf(request, id);
  await expect(other.page.locator("[data-save-status=saved]")).toBeVisible();

  const firstReportSave = writes.findIndex((w) => w.method === "PUT" && !w.url.includes("/files/"));
  expect(firstReportSave).toBe(0);
  expect(
    writes.filter((w) => w.method === "PUT" && !w.url.includes("/files/") && !(w.body ?? "").includes(nextName)),
  ).toEqual([]);
  expect((await stored(request, id)).report.dataSources[0]!.snapshot!.hash).toBe(snapshot.hash);
  await other.close();
});

test("a report without a snapshot reference still opens with the reattach flow", async ({ page, browser, request }, info) => {
  const id = await newReport(page);
  await attach(page, small);
  await snapshotOf(request, id);

  const current = await stored(request, id);
  const dataSource = current.report.dataSources[0]!;
  delete dataSource.snapshot;
  const saved = await request.put(`/api/reports/${encodeURIComponent(id)}?baseRev=${current.rev}`, {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({ ...current.report, id }),
  });
  expect(saved.ok()).toBe(true);
  await request.delete(`/api/reports/${encodeURIComponent(id)}/files/${dataSource.id}`);

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expect(other.page.getByRole("button", { name: "Re-attach sales.csv" }).first()).toBeVisible();
  await other.close();
});

test.afterEach(() => {
  for (const note of test.info().annotations) if (note.type === "csv" && note.description) rmSync(note.description, { force: true });
});

test("a 1M-row CSV reopens from its snapshot in a fresh browser, within budget", async ({ page, browser, request }, info) => {
  test.skip(!process.env.QUERYCAST_PERF, "set QUERYCAST_PERF=1 to measure");
  // oxlint-disable-next-line querycast/no-test-timeout-or-retry -- 1M-row perf benchmark gated by QUERYCAST_PERF=1
  test.setTimeout(300_000);
  const file = info.outputPath("snapshot-1m.csv");
  execFileSync("node", ["scripts/gen-csv.mjs", file, "--rows", "1000000", "--numbers", "plain", "--end", "2024-12-30"]);
  test.info().annotations.push({ type: "csv", description: file });

  const id = await newReport(page);
  const attachStart = Date.now();
  await attach(page, file, 180_000);
  const snapshot = await snapshotOf(request, id);
  const snapshotMs = Date.now() - attachStart;
  expect(snapshot.rowCount).toBe(1_000_000);

  const other = await freshPage(browser, info.project.use.baseURL!);
  const openStart = Date.now();
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "1M rows", 120_000);
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 120_000 });
  await expect(other.page.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
  const openMs = Date.now() - openStart;
  console.log(`1M rows: attach + snapshot upload ${snapshotMs} ms, open in a fresh browser ${openMs} ms`);
  expect(openMs).toBeLessThan(90_000);
  await other.close();
});

test("a chart waits for its data snapshot to download instead of showing a query error", async ({ page, request }) => {
  const id = await newReport(page);
  await attach(page, small);
  await snapshotOf(request, id);
  await page.getByRole("button", { name: "Bar", exact: true }).click();
  await expect(page.locator(".react-grid-item canvas, [data-widget-id] canvas").first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => JSON.stringify((await stored(request, id)).report).includes('"bar"'), { timeout: 15_000 }).toBe(true);

  let releaseBlob!: () => void;
  let markBlobRequested!: () => void;
  const blobRequested = new Promise<void>((resolve) => {
    markBlobRequested = resolve;
  });
  const blobGate = new Promise<void>((resolve) => {
    releaseBlob = resolve;
  });
  await page.route("**/blobs/**", async (route) => {
    if (route.request().method() === "GET") {
      markBlobRequested();
      await blobGate;
    }
    await route.continue();
  });
  await page.addInitScript(() => {
    const win = window as unknown as { __sawLoadError?: boolean };
    win.__sawLoadError = false;
    const scan = () => {
      const text = document.body?.innerText ?? "";
      if (/does not exist|couldn't load/.test(text)) win.__sawLoadError = true;
    };
    const start = () => {
      if (!document.body) return;
      scan();
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  });
  const errors: string[] = [];
  page.on("console", (message) => { if (/does not exist/.test(message.text())) errors.push(message.text()); });
  await page.reload();
  await blobRequested;
  await expect(page.locator("[data-widget-id]").first()).toBeVisible();
  await expect(page.getByText("Data isn't loaded")).toBeVisible();
  await expect(page.getByText(/Starting data engine/)).toHaveCount(0);
  await expect(page.getByText(/does not exist|couldn't load/)).toHaveCount(0);
  releaseBlob();
  await expect(page.locator(".react-grid-item canvas, [data-widget-id] canvas").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/couldn't load/)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __sawLoadError?: boolean }).__sawLoadError)).toBe(false);
  expect(errors).toEqual([]);
});

test("adding sample data and reloading immediately keeps the source and its data", async ({ page }) => {
  await newReport(page);
  await expect(page.getByText(/stored on this server as a data snapshot/i)).toBeVisible();
  await expect(page.getByText(/stays in your browser|nothing is uploaded/i)).toHaveCount(0);
  const deletedFiles: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "DELETE" && /\/api\/reports\/[^/]+\/files\//.test(req.url())) deletedFiles.push(req.url());
  });

  await page.getByRole("button", { name: "Sample data", exact: true }).click();
  await page.getByRole("button", { name: "Load sample" }).click();
  await expectInDataPanel(page, "50K rows");

  await page.reload();

  await expectInDataPanel(page, "50K rows");
  await expect(page.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
  await expect(page.getByText("needs its data file")).toHaveCount(0);
  expect(deletedFiles).toEqual([]);

  await (await openDataPanel(page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(page.getByRole("cell", { name: /APAC|EMEA|North America/ }).first()).toBeVisible({ timeout: 30_000 });
});

async function waitForCached(page: Page, hash: string) {
  await expect
    .poll(
      () =>
        page.evaluate(async (key) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open("querycast");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          try {
            return await new Promise<boolean>((resolve, reject) => {
              const req = db.transaction("files", "readonly").objectStore("files").get(key);
              req.onsuccess = () => resolve(req.result !== undefined);
              req.onerror = () => reject(req.error);
            });
          } finally {
            db.close();
          }
        }, `sha256/${hash}`),
      { timeout: 30_000 },
    )
    .toBe(true);
}

test("reopening a report or another report with the same data downloads no snapshots a second time", async ({ page, browser, request }, info) => {
  const rows = `APAC,${Date.now() % 100000}\nEMEA,20\nAmericas,30\n`;
  const id1 = await newReport(page);
  await attach(page, csv(rows));
  const snap1 = await snapshotOf(request, id1);
  const typed1 = await typedOf(request, id1);

  const id2 = await newReport(page);
  await attach(page, csv(rows));
  const snap2 = await snapshotOf(request, id2);
  const typed2 = await typedOf(request, id2);
  expect(snap2.hash).toBe(snap1.hash);
  expect(typed2.hash).toBe(typed1.hash);

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.clock.install();
  const downloads = trackDownloads(other.page);
  await other.page.goto(`/r/${encodeURIComponent(id1)}`);
  await expectInDataPanel(other.page, "3 rows");
  await expect.poll(() => downloaded(downloads, typed1.hash)).toBe(true);
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => downloaded(downloads, snap1.hash), { timeout: 30_000 }).toBe(true);
  await waitForCached(other.page, typed1.hash);
  await waitForCached(other.page, snap1.hash);

  downloads.length = 0;
  await other.page.reload();
  await expectInDataPanel(other.page, "3 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await other.page.clock.fastForward(350);
  await other.page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(other.page.getByRole("dialog").getByText("Fields up to date")).toBeVisible();
  expect(downloads).toEqual([]);

  downloads.length = 0;
  await other.page.goto(`/r/${encodeURIComponent(id2)}`);
  await expectInDataPanel(other.page, "3 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await other.page.clock.fastForward(350);
  await other.page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(other.page.getByRole("dialog").getByText("Fields up to date")).toBeVisible();
  expect(downloads).toEqual([]);
  await other.close();
});

test("a report whose source changed downloads only the new snapshot", async ({ page, browser, request }, info) => {
  const unique = Date.now() % 100000;
  const firstFile = { name: "alpha.csv", mimeType: "text/csv", buffer: Buffer.from(`country,units\nJP,${unique}\nDE,20\n`) };
  const secondFile = {
    name: "beta.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `market,amount\nNorth,oops\n${Array.from({ length: 25 }, (_, i) => `${["North", "South"][i % 2]},${i + 1 + unique}`).join("\n")}\n`,
    ),
  };

  const id = await newReport(page);
  await attach(page, firstFile);
  await attach(page, secondFile);

  await expect.poll(async () => {
    const sources = (await stored(request, id)).report.dataSources;
    return sources.length === 2 && sources.every((s) => Boolean(s.snapshot?.hash && s.snapshot?.typed?.hash));
  }, { timeout: 90_000 }).toBe(true);

  const before = (await stored(request, id)).report.dataSources;
  const firstSnap = before[0]!.snapshot!;
  const firstTyped = firstSnap.typed!;
  const secondSnap = before[1]!.snapshot!;
  const secondTypedV1 = secondSnap.typed!;

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.clock.install();
  const downloads = trackDownloads(other.page);
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "2 rows");
  await expectInDataPanel(other.page, "26 rows");
  await Promise.all([
    waitForCached(other.page, firstTyped.hash),
    waitForCached(other.page, secondTypedV1.hash),
    waitForCached(other.page, firstSnap.hash),
    waitForCached(other.page, secondSnap.hash),
  ]);

  await (await openDataPanel(page)).getByRole("button", { name: "Market", exact: true }).click();
  await expect(page.getByLabel("Type for Amount")).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Type for Amount").selectOption("number");
  await expect(page.getByText("1 value could not be parsed")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();

  await expect.poll(
    async () => (await stored(request, id)).report.dataSources[1]?.snapshot?.typed?.hash,
    { timeout: 60_000 },
  ).not.toBe(secondTypedV1.hash);
  const secondTypedV2 = (await stored(request, id)).report.dataSources[1]!.snapshot!.typed!;
  expect(secondTypedV2.hash).not.toBe(secondTypedV1.hash);

  downloads.length = 0;
  await other.page.reload();
  await expectInDataPanel(other.page, "2 rows");
  await expectInDataPanel(other.page, "26 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Market", exact: true }).click();
  await expect(other.page.getByText("1 value could not be parsed")).toBeVisible({ timeout: 30_000 });
  await other.page.clock.fastForward(350);
  await other.page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(other.page.getByRole("dialog").getByText("Fields up to date")).toBeVisible();
  await other.page.getByRole("button", { name: "Close", exact: true }).click();
  await (await openDataPanel(other.page)).getByRole("button", { name: "Country", exact: true }).click();
  await other.page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(other.page.getByRole("dialog").getByText("Fields up to date")).toBeVisible();

  expect(downloaded(downloads, secondTypedV2.hash)).toBe(true);
  expect(downloaded(downloads, firstTyped.hash)).toBe(false);
  expect(downloaded(downloads, firstSnap.hash)).toBe(false);
  expect(downloaded(downloads, secondSnap.hash)).toBe(false);
  expect(downloaded(downloads, secondTypedV1.hash)).toBe(false);
  await other.close();
});

test("corrupted cached snapshot bytes fail hash verification and fall back to downloading", async ({ page, browser, request }, info) => {
  const rows = `APAC,${Date.now() % 100000}\nEMEA,20\nAmericas,30\n`;
  const id = await newReport(page);
  await attach(page, csv(rows));
  const snap = await snapshotOf(request, id);
  const typed = await typedOf(request, id);

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.clock.install();
  const downloads = trackDownloads(other.page);
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "3 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await waitForCached(other.page, typed.hash);
  await waitForCached(other.page, snap.hash);

  await other.page.evaluate(async (hash) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put({ blob: new Blob(["corrupted-snapshot-bytes"]), size: 24 }, `sha256/${hash}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, typed.hash);

  downloads.length = 0;
  await other.page.reload();
  await expectInDataPanel(other.page, "3 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => downloaded(downloads, typed.hash)).toBe(true);
  expect(downloaded(downloads, snap.hash)).toBe(false);
  await waitForCached(other.page, typed.hash);

  downloads.length = 0;
  await other.page.reload();
  await expectInDataPanel(other.page, "3 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible({ timeout: 30_000 });
  await other.page.clock.fastForward(350);
  await other.page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(other.page.getByRole("dialog").getByText("Fields up to date")).toBeVisible();
  expect(downloads).toEqual([]);
  await other.close();
});
