import { expect, test, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Report } from "../../src/document/types";
import { clickDataSourceAction, openDataPanel } from "../sampleCsv";
import { apiAs, bigquery, BIGQUERY_SCOPE, connectBigQuery, freshPage, installGoogleBrowser, person, signIn, viewLink, type Person } from "../googleServer";

const SCHEMA = [
  { name: "order_date", type: "DATE" },
  { name: "region", type: "STRING" },
  { name: "revenue", type: "FLOAT64" },
  { name: "units", type: "INT64" },
  { name: "active", type: "BOOL" },
  { name: "tags", type: "STRING", mode: "REPEATED" },
];
const ROWS = [
  ["2026-01-10", "APAC", 100, 1, true, ["vip"]],
  ["2026-01-15", "EMEA", 200, 2, true, []],
  ["2026-02-05", "EMEA", 50, 3, false, []],
  ["2026-02-20", "AMER", 300, 4, true, ["vip"]],
];

async function ordersTable(who: Person) {
  const ref = { projectId: `e2e-${who.googleSub.replace(/[^a-z0-9]/gi, "").slice(-12).toLowerCase()}`, datasetId: "sales", tableId: "orders" };
  await bigquery.table({ ref, schema: SCHEMA, rows: ROWS, location: "EU" });
  return ref;
}

function watchBigQueryRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/bigquery/")) seen.push(req);
  });
  return seen;
}

function expectNoSql(requests: readonly Request[]) {
  expect(requests.length).toBeGreaterThan(0);
  for (const req of requests) {
    const body = req.postData() ?? "";
    expect(body).not.toMatch(/\bSELECT\b|\bFROM\s+`/i);
  }
}

test("an author grants BigQuery access, connects a table with a billing project, and manages its freshness, byte cap, preview and Refresh now", async ({ page }) => {
  const ada = person("ada");
  const ref = await ordersTable(ada);
  const browser = await installGoogleBrowser(page, ada);
  const requests = watchBigQueryRequests(page);
  await signIn(page, ada);

  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  const reportId = decodeURIComponent(new URL(page.url()).pathname.slice(3));
  await page.getByRole("button", { name: "All connectors" }).click();
  await page.getByRole("dialog", { name: "Add data" }).getByRole("button", { name: "BigQuery", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect BigQuery table" });
  await expect(dialog.getByTestId("bigquery-owner-notice")).toContainText("Every viewer sees what your Google account can read");

  await dialog.getByRole("button", { name: "Connect Google for BigQuery" }).click();
  await expect(dialog.getByText(/BigQuery access granted/)).toBeVisible({ timeout: 30_000 });
  expect(browser.scopes).toEqual([BIGQUERY_SCOPE]);

  await dialog.getByLabel("Table or view path").fill(`${ref.projectId}.${ref.datasetId}.${ref.tableId}`);
  await dialog.getByRole("button", { name: "Bill queries to a different project" }).click();
  await dialog.getByLabel("Billing project ID (optional)").fill(`${ref.projectId}-bi`);
  await dialog.getByRole("button", { name: "Connect table" }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  const panel = await openDataPanel(page);
  await expect(panel.getByText(`${ref.projectId}.${ref.datasetId}.${ref.tableId}`)).toBeVisible();
  await expect(panel.getByText("4 rows").first()).toBeVisible();
  await clickDataSourceAction(page, "Edit fields");
  const editor = page.getByRole("dialog");
  const settings = editor.getByTestId("bigquery-settings");
  await expect(settings).toContainText(`${ref.projectId}.${ref.datasetId}.${ref.tableId}`);
  await expect(settings).toContainText(`${ref.projectId}-bi`);
  await expect(settings).toContainText("EU");

  await expect(editor.getByRole("cell", { name: "AMER" })).toBeVisible({ timeout: 30_000 });
  expect((await bigquery.calls(ref.projectId)).previews).toBeGreaterThan(0);

  await settings.getByRole("combobox", { name: "BigQuery data freshness" }).click();
  await page.getByRole("option", { name: "Live (no cache)" }).click();
  await expect(settings.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await settings.getByRole("combobox", { name: "Max bytes per query" }).click();
  await page.getByRole("option", { name: "No limit" }).click();
  await expect(settings.getByRole("status").filter({ hasText: "No limit" })).toBeVisible();

  await bigquery.table({ ref, schema: [...SCHEMA, { name: "channel", type: "STRING" }], rows: ROWS.map((r) => [...r, "web"]), location: "EU" });
  const refresh = settings.getByRole("button", { name: "Refresh now" });
  await refresh.click();
  await expect(settings.getByRole("status").filter({ hasText: /Refreshed · 1 field updated/ })).toBeVisible({ timeout: 30_000 });
  await expect(editor.getByText("channel").first()).toBeVisible();

  const api = await apiAs(ada);
  const listed = (await (await api.get(`/api/reports/${encodeURIComponent(reportId)}/bigquery/bindings`)).json()) as {
    bindings: Record<string, { freshnessSeconds: number; maxBytesBilled: number | null; billingProjectId: string | null; revision: number }>;
  };
  const [binding] = Object.values(listed.bindings);
  expect(binding).toMatchObject({ freshnessSeconds: 0, maxBytesBilled: null, billingProjectId: `${ref.projectId}-bi` });
  expect(Number.isInteger(binding!.revision)).toBe(true);
  for (const req of requests) expect(req.postData() ?? "").not.toMatch(/\bSELECT\b/i);
});

async function bigQueryReport(api: APIRequestContext, ref: { projectId: string; datasetId: string; tableId: string }) {
  const dsId = "ds_bq";
  const ds: DataSource = {
    id: dsId,
    name: "Orders",
    kind: "bigquery",
    fileName: `${ref.projectId}.${ref.datasetId}.${ref.tableId}`,
    rowCount: 4,
    fields: [
      { id: "order_date", sourceName: "order_date", name: "Order date", type: "date", role: "dimension", nativeType: "DATE" },
      { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
      { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64", defaultAgg: "sum" },
      { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric", nativeType: "INT64", defaultAgg: "sum" },
    ],
    bigquery: { ...ref, location: "EU" },
  };
  const widget = (id: string, type: DataWidget["type"], x: number, y: number, query: Partial<DataWidget["query"]>): DataWidget => ({
    id,
    type,
    dataSourceId: dsId,
    layout: { x, y, w: 8, h: type === "dropdown" || type === "daterange" || type === "slider" ? 3 : 8 },
    query: { dimensions: [], metrics: [], filters: [], sort: [], ...query },
    style: {},
  });
  const widgets = [
    widget("w_score", "scorecard", 0, 0, { metrics: [{ fieldId: "revenue", agg: "sum" }] }),
    widget("w_bar", "bar", 8, 0, { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }] }),
    widget("w_pie", "pie", 16, 0, { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "units", agg: "sum" }] }),
    widget("w_drop", "dropdown", 0, 8, { dimensions: [{ fieldId: "region" }] }),
    widget("w_dates", "daterange", 8, 8, { dimensions: [{ fieldId: "order_date" }] }),
    widget("w_slider", "slider", 16, 8, { dimensions: [{ fieldId: "revenue" }] }),
  ];
  const empty = createEmptyReport("BigQuery sales");
  const report: Report = { ...empty, dataSources: [ds], pages: [{ ...empty.pages[0]!, widgets }] };
  const created = await api.post("/api/reports", { headers: { "content-type": "application/json" }, data: serializeReport(report) });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const bound = await api.post(`/api/reports/${encodeURIComponent(id)}/bigquery/bind`, { data: { dataSourceId: dsId, ...ref } });
  expect(bound.status(), await bound.text()).toBe(200);
  return id;
}

const cell = (page: Page, id: string) => page.locator(`.qc-page [data-widget-id="${id}"]`);

test("charts and controls on a BigQuery table run live through the server, filter together, and render for a view link", async ({ page, browser }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectBigQuery(api, ada);
  const ref = await ordersTable(ada);
  const id = await bigQueryReport(api, ref);
  await installGoogleBrowser(page, ada);
  const requests = watchBigQueryRequests(page);
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);

  await expect(cell(page, "w_score")).toContainText("650", { timeout: 30_000 });
  await expect(cell(page, "w_bar").locator("canvas").first()).toBeVisible();
  await expect(cell(page, "w_pie").locator("canvas").first()).toBeVisible();
  await expect.poll(async () => (await bigquery.calls(ref.projectId)).queries.length).toBeGreaterThanOrEqual(3);

  await page.getByRole("button", { name: "View", exact: true }).click();
  await cell(page, "w_slider").hover();
  await expect(cell(page, "w_slider").getByTestId("slider-range")).toHaveText(/50\s*–\s*300/, { timeout: 30_000 });
  const dates = cell(page, "w_dates").getByRole("button", { name: /Order date range/ });
  await dates.click();
  await expect(page.getByRole("listbox", { name: "Presets" })).toBeVisible();
  await page.keyboard.press("Escape");

  const dropdown = cell(page, "w_drop").getByRole("button", { name: /Region: All/ });
  await dropdown.hover();
  await dropdown.click();
  await page.getByRole("option", { name: /^EMEA/ }).click();
  await page.keyboard.press("Escape");
  await expect(cell(page, "w_score")).toContainText("250", { timeout: 30_000 });

  const calls = await bigquery.calls(ref.projectId);
  expect(calls.queries.every((q) => q.billingProjectId === ref.projectId && q.maxBytesBilled === 1024 ** 3)).toBe(true);
  expect(calls.queries.some((q) => q.sql.includes("'EMEA'"))).toBe(true);
  expectNoSql(requests);

  const link = await viewLink(api, id);
  const viewer = await freshPage(browser);
  const viewerRequests = watchBigQueryRequests(viewer.page);
  await viewer.page.route(/^https:\/\/(accounts|apis|bigquery)\.google(apis)?\.com\//, (route) => route.abort());
  await viewer.page.goto(link);
  await expect(cell(viewer.page, "w_score")).toContainText("650", { timeout: 30_000 });
  await expect(cell(viewer.page, "w_bar").locator("canvas").first()).toBeVisible();
  // View data on a live source shows the chart's aggregated rows and downloads CSV through the server (never raw rows).
  await cell(viewer.page, "w_bar").hover();
  await cell(viewer.page, "w_bar").getByRole("button", { name: "View data" }).click();
  const barData = viewer.page.getByRole("dialog", { name: /Data for/ });
  await expect(barData.getByRole("row")).toHaveCount(4);
  await expect(barData).toContainText("EMEA");
  await expect(barData).toContainText("250");
  await expect(barData).not.toContainText("2026-01-15");
  await barData.getByRole("button", { name: "Download CSV" }).click();
  await expect(barData.getByTestId("download-outcome")).toContainText("Downloaded 3 rows.");
  await viewer.page.keyboard.press("Escape");
  await expect(barData).toHaveCount(0);
  // Print draws a second copy of every widget and opens the dialog only once each one has drawn.
  await viewer.page.evaluate(() => (window.print = () => void (document.body.dataset.printed = "1")));
  await viewer.page.getByRole("button", { name: "Print or save as PDF" }).click();
  await expect(viewer.page.locator("body[data-printed]")).toHaveCount(1, { timeout: 30_000 });
  const printRoot = viewer.page.locator("[data-print-root]");
  await expect(printRoot.locator('[data-skeleton], [aria-busy="true"]')).toHaveCount(0);
  await expect(printRoot.locator('[data-echarts="ready"] svg')).toHaveCount(2);
  await viewer.page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(printRoot).toHaveCount(0);
  expectNoSql(viewerRequests);
  await viewer.close();
});

test("a co-editor sees the byte cap read-only and Live switched off, with the connection owner's name", async ({ browser }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectBigQuery(api, ada);
  const ref = await ordersTable(ada);
  const id = await bigQueryReport(api, ref);

  const grace = person("grace");
  const coeditor = await freshPage(browser);
  await signIn(coeditor.page, grace, `/r/${encodeURIComponent(id)}`);
  await openDataPanel(coeditor.page);
  await clickDataSourceAction(coeditor.page, "Edit fields");
  const settings = coeditor.page.getByRole("dialog").getByTestId("bigquery-settings");
  await expect(settings.getByTestId("bigquery-max-bytes-readonly")).toContainText(`only ${ada.email} can change it`, { timeout: 30_000 });
  await expect(settings.getByRole("combobox", { name: "Max bytes per query" })).toHaveCount(0);
  await settings.getByRole("combobox", { name: "BigQuery data freshness" }).click();
  const live = coeditor.page.getByRole("option", { name: "Live (no cache)" });
  await expect(live).toHaveAttribute("aria-disabled", "true");
  await expect(live).toHaveAttribute("title", `Only ${ada.email} can switch to Live`);
  await coeditor.page.keyboard.press("Escape");
  await coeditor.close();
});
