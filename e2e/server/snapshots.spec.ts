import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { expectInDataPanel, openDataPanel } from "../sampleCsv";

const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);
const blobDir = join(tmpdir(), `querycast-e2e-${serverPort}`, "blobs");
const csv = (rows: string) => ({ name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(`region,revenue\n${rows}`) });
const small = csv("APAC,10\nEMEA,20\nAmericas,30\n");

type StoredReport = { rev: number; report: { dataSources: { id: string; snapshot?: { hash: string; rowCount: number; createdAt: string } }[] } };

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

async function freshPage(browser: Browser, baseURL: string) {
  const context = await browser.newContext({ baseURL });
  return { page: await context.newPage(), close: () => context.close() };
}

// "oops" is the first row, so it is in the data editor's 20-row preview.
const withBadValue = csv(`APAC,oops\n${Array.from({ length: 30 }, (_, i) => `${["APAC", "EMEA", "Americas"][i % 3]},${i + 1}`).join("\n")}\n`);

test("saving a CSV stores one data snapshot, which the server queries for a fresh browser that never downloads it", async ({ page, browser, request }, info) => {
  const id = await newReport(page);
  await attach(page, withBadValue);
  const snapshot = await snapshotOf(request, id);
  expect(snapshot).toMatchObject({ rowCount: 31, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });

  const second = await newReport(page);
  await attach(page, withBadValue);
  expect((await snapshotOf(request, second)).hash).toBe(snapshot.hash);
  const stores = readdirSync(blobDir).map((workspace) => readdirSync(join(blobDir, workspace)).filter((name) => name === snapshot.hash).length);
  expect(stores.reduce((sum, n) => sum + n, 0)).toBe(1);

  const other = await freshPage(browser, info.project.use.baseURL!);
  const downloads: string[] = [];
  other.page.on("request", (req) => {
    if (req.method() === "GET" && /\/(blobs|files)\//.test(req.url())) downloads.push(req.url());
  });
  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(other.page, "31 rows");
  await (await openDataPanel(other.page)).getByRole("button", { name: "Region", exact: true }).click();
  await expect(other.page.getByRole("cell", { name: "APAC" }).first()).toBeVisible();
  await other.page.getByLabel("Type for Revenue").selectOption("text");
  await expect(other.page.getByRole("cell", { name: "oops" })).toBeVisible();
  expect(downloads).toEqual([]);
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
  expect(files).toEqual([dsId]);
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

