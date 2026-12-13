import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { sheetValuesToTable } from "../../src/data/sheetValues";
import { textTableToParquet } from "../../src/data/textParquet";

// Opt-in perf benchmark for large bound sheets:
//   QUERYCAST_PERF=1 bunx playwright test --project=server e2e/server/bound-sheets.perf.spec.ts

test.skip(!process.env.QUERYCAST_PERF, "set QUERYCAST_PERF=1 to measure");

const ROWS = Number(process.env.QUERYCAST_PERF_ROWS ?? 400_000);
type Stored = { rev: number; report: { name: string; pages: { widgets: unknown[] }[]; dataSources: { id: string; snapshot?: { hash: string; typed?: { hash: string } } }[] } };
const stored = async (request: APIRequestContext, id: string) => (await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as Stored;

async function upload(request: APIRequestContext, reportId: string, bytes: Uint8Array): Promise<string> {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const asked = (await (await request.post("/api/blobs/uploads", { data: { sha256: hash, size: bytes.byteLength, reportId } })).json()) as { exists: boolean; url: string };
  if (!asked.exists) expect((await request.put(asked.url, { data: Buffer.from(bytes) })).ok()).toBe(true);
  return hash;
}

async function bindTo(page: Page, id: string, dsId: string, snapshot: { hash: string; rowCount: number }) {
  await page.route(`**/api/reports/${encodeURIComponent(id)}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const res = await route.fetch();
    const body = await res.json();
    const asOf = new Date().toISOString();
    await route.fulfill({ response: res, json: { ...body, bindings: { [dsId]: { snapshot: { ...snapshot, asOf, download: { url: "/unused" } }, refreshing: false } } } });
  });
}

async function timeOpen(browser: Browser, baseURL: string, id: string, dsId: string, snapshot: { hash: string; rowCount: number }) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await bindTo(page, id, dsId, snapshot);
  const downloads: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "GET" && /\/blobs\//.test(req.url())) downloads.push(req.url());
  });
  const start = Date.now();
  await page.goto(`/r/${encodeURIComponent(id)}#view`);
  await expect(page.locator("main").getByText(/^\d[\d.,]*\s?[KM]?$/).first()).toBeVisible({ timeout: 180_000 });
  const ms = Date.now() - start;
  await context.close();
  return { ms, downloads };
}

test("open times of a large bound sheet, changed vs unchanged", async ({ page, browser, request }, info) => {
  // oxlint-disable-next-line querycast/no-test-timeout-or-retry -- 1M-row perf benchmark gated by QUERYCAST_PERF=1
  test.setTimeout(900_000);
  const file = join(tmpdir(), `querycast-bound-perf-${process.pid}.csv`);
  execFileSync("node", ["scripts/gen-csv.mjs", file, "--rows", String(ROWS), "--numbers", "plain", "--end", "2024-12-30"]);
  try {
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const values = lines.map((line) => line.split(","));
    const googleJsonMb = Buffer.byteLength(JSON.stringify({ valueRanges: [{ valueRange: { values } }] })) / 1024 / 1024;

    const convertStart = Date.now();
    const bytesA = textTableToParquet(sheetValuesToTable(values), { compress: (b) => gzipSync(b) });
    const serverMs = Date.now() - convertStart;
    const changed = values.map((row, i) => (i === 1 ? [...row.slice(0, 6), "999", ...row.slice(7)] : row));
    const bytesB = textTableToParquet(sheetValuesToTable(changed), { compress: (b) => gzipSync(b) });

    await page.goto("/");
    await page.getByRole("button", { name: "New report" }).click();
    await expect(page).toHaveURL(/\/r\//);
    const id = decodeURIComponent(new URL(page.url()).pathname.slice(3));
    await page.getByLabel("Choose CSV files").setInputFiles(file);
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible({ timeout: 300_000 });
    await expect.poll(async () => (await stored(request, id)).report.dataSources[0]?.snapshot?.typed, { timeout: 300_000 }).toBeTruthy();
    await page.goto("about:blank");
    let current = await stored(request, id);
    const dsId = current.report.dataSources[0]!.id;
    const report = {
      ...current.report,
      id,
      dataSources: [{ ...current.report.dataSources[0], kind: "sheets", sheet: { id: "1AbcFile", published: false, private: true, gid: "7", dataCredentials: "owner" } }],
      pages: [{ ...current.report.pages[0], widgets: [{ id: "w_rows", type: "scorecard", dataSourceId: dsId, layout: { x: 0, y: 0, w: 6, h: 4 }, query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] }, style: {} }] }],
    };
    expect((await request.put(`/api/reports/${encodeURIComponent(id)}?baseRev=${current.rev}`, { headers: { "content-type": "application/json" }, data: JSON.stringify(report) })).ok()).toBe(true);

    const hashA = await upload(request, id, bytesA);
    const hashB = await upload(request, id, bytesB);
    const rowCount = values.length - 1;

    const editorContext = await browser.newContext({ baseURL: info.project.use.baseURL! });
    const editor = await editorContext.newPage();
    await bindTo(editor, id, dsId, { hash: hashA, rowCount });
    await editor.goto(`/r/${encodeURIComponent(id)}`);
    const name = editor.getByRole("textbox", { name: "Report name" });
    await expect(name).toBeVisible();
    await expect(editor.locator("main").getByText(/^\d[\d.,]*\s?[KM]?$/).first()).toBeVisible({ timeout: 300_000 });
    await name.fill("Bound perf");
    await name.press("Enter");
    await expect
      .poll(async () => {
        current = await stored(request, id);
        const snapshot = current.report.dataSources[0]?.snapshot;
        return snapshot?.hash === hashA && Boolean(snapshot.typed);
      }, { timeout: 300_000 })
      .toBe(true);
    await editorContext.close();
    const typedA = current.report.dataSources[0]!.snapshot!.typed!.hash;

    const runs = Number(process.env.QUERYCAST_PERF_RUNS ?? 3);
    const unchanged: number[] = [];
    const changedMs: number[] = [];
    for (let i = 0; i < runs; i++) {
      const u = await timeOpen(browser, info.project.use.baseURL!, id, dsId, { hash: hashA, rowCount });
      expect(u.downloads.some((url) => url.includes(typedA))).toBe(true);
      expect(u.downloads.some((url) => url.includes(hashA))).toBe(false);
      unchanged.push(u.ms);
      const c = await timeOpen(browser, info.project.use.baseURL!, id, dsId, { hash: hashB, rowCount });
      expect(c.downloads.some((url) => url.includes(hashB))).toBe(true);
      expect(c.downloads.some((url) => url.includes(typedA))).toBe(false);
      changedMs.push(c.ms);
    }
    const report_ = [
      `bound sheet ${rowCount} rows x ${values[0]!.length} cols, Google JSON ${googleJsonMb.toFixed(1)} MB`,
      `server conversion + Parquet ${serverMs} ms, data snapshot ${(bytesA.byteLength / 1024 / 1024).toFixed(1)} MB`,
      `open unchanged (typed snapshot) ${unchanged.join(", ")} ms`,
      `open changed (data snapshot) ${changedMs.join(", ")} ms`,
    ];
    console.log(report_.join("\n"));
  } finally {
    rmSync(file, { force: true });
  }
});
