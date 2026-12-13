import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { openDataPanel } from "../sampleCsv";

const staticPort = Number(process.env.PW_PORT ?? 5173);
const staticApp = `http://localhost:${staticPort}`;
const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);
const blobDir = join(tmpdir(), `querycast-e2e-${serverPort}`, "blobs");

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
// Unique rows per run, so no blob from another test or an earlier run can match these hashes.
const salt = Date.now() % 1_000_000;
const sales = { name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(`region,revenue\nAPAC,${salt}\nEMEA,20\nAmericas,30\n`) };
const targets = { name: "targets.csv", mimeType: "text/csv", buffer: Buffer.from(`region,target\nAPAC,${salt}\nEMEA,25\n`) };

type StoredReport = {
  id: string;
  report: {
    dataSources: { id: string; name: string; snapshot?: { hash: string; rowCount: number } }[];
    pages: { widgets: { id: string; kind?: string; image?: { fileId?: string; src?: string } }[] }[];
  };
};

const reportId = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice(3));
const blobCopies = (sha256: string) =>
  existsSync(blobDir) ? readdirSync(blobDir).reduce((n, workspace) => n + readdirSync(join(blobDir, workspace)).filter((name) => name === sha256).length, 0) : 0;

async function attach(page: Page, file: typeof sales) {
  await page.getByLabel("Choose CSV files").setInputFiles(file);
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();
}

test("a report built on the static app moves to the server in one export and one import", async ({ browser, request }, info) => {
  const local = await browser.newContext({ baseURL: staticApp });
  const app = await local.newPage();
  await app.goto("/");
  await app.getByRole("button", { name: "New report" }).click();
  await expect(app).toHaveURL(/\/r\//);
  await attach(app, sales);
  await attach(app, targets);
  await app.getByRole("button", { name: "Add", exact: true }).first().click();
  const [chooser] = await Promise.all([app.waitForEvent("filechooser"), app.getByRole("option", { name: /Image/ }).click()]);
  await chooser.setFiles({ name: "logo.png", mimeType: "image/png", buffer: PIXEL_PNG });
  await expect(app.locator("[data-widget-id] img")).toBeVisible();

  const [download] = await Promise.all([app.waitForEvent("download"), app.getByRole("button", { name: "Export", exact: true }).click().then(() => app.getByRole("menuitem", { name: /Report with data/ }).click())]);
  expect(download.suggestedFilename()).toMatch(/\.querycast\.zip$/);
  const bundlePath = info.outputPath("bundle.querycast.zip");
  await download.saveAs(bundlePath);
  const bundle = readFileSync(bundlePath);
  expect(bundle.subarray(0, 2).toString()).toBe("PK");
  expect(bundle.includes(Buffer.from("PAR1"))).toBe(true); // the data travels as Parquet
  expect(bundle.includes(Buffer.from("images/img_"))).toBe(true);
  await local.close();

  const remote = await browser.newContext({ baseURL: `http://127.0.0.1:${serverPort}` });
  const page = await remote.newPage();
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await page.getByLabel("Import report file").setInputFiles(bundlePath);
  const panel = await openDataPanel(page);
  await expect(panel.getByRole("button", { name: "sales", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole("button", { name: "targets", exact: true })).toBeVisible();
  await expect(panel.getByText("3 rows")).toBeVisible();
  await expect(panel.getByText("2 rows")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
  await expect(page.getByText("needs its data file")).toHaveCount(0);
  const image = page.locator("[data-widget-id] img");
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

  const id = reportId(page);
  const stored = (await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as StoredReport;
  expect(stored.report.dataSources.map((d) => [d.name, d.snapshot?.rowCount])).toEqual([["sales", 3], ["targets", 2]]);
  const hashes = stored.report.dataSources.map((d) => d.snapshot!.hash);
  for (const hash of hashes) expect(blobCopies(hash)).toBe(1);
  const files = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files`)).json()) as string[];
  expect(files).toHaveLength(3);

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await page.getByLabel("Import report file").setInputFiles(bundlePath);
  await expect((await openDataPanel(page)).getByRole("button", { name: "sales", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => reportId(page)).not.toBe(id);
  const second = (await (await request.get(`/api/reports/${encodeURIComponent(reportId(page))}`)).json()) as StoredReport;
  expect(second.report.dataSources.map((d) => d.snapshot!.hash)).toEqual(hashes);
  for (const hash of hashes) expect(blobCopies(hash)).toBe(1);
  await remote.close();
  writeFileSync(bundlePath, "");
});
