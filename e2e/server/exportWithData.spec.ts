import { readFileSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { openDataPanel } from "../sampleCsv";

const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const salt = Date.now() % 1_000_000;
const sales = { name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(`region,revenue\nAPAC,${salt}\nEMEA,20\nAmericas,30\n`) };
const targets = { name: "targets.csv", mimeType: "text/csv", buffer: Buffer.from(`region,target\nAPAC,${salt}\nEMEA,25\n`) };

type StoredReport = {
  id: string;
  report: {
    dataSources: { id: string; name: string; snapshot?: { hash: string; rowCount: number } }[];
  };
};

const reportId = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice(3));

async function attach(page: Page, file: typeof sales) {
  await page.getByLabel("Choose CSV files").setInputFiles(file);
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();
}

test("a report exports with its Parquet snapshots and images and imports cleanly into a fresh context", async ({ browser, request }, info) => {
  const local = await browser.newContext({ baseURL: `http://127.0.0.1:${serverPort}` });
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

  const [download] = await Promise.all([
    app.waitForEvent("download"),
    app.getByRole("button", { name: "Export", exact: true }).click().then(() => app.getByRole("menuitem", { name: /Report with data/ }).click()),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.querycast\.zip$/);
  const bundlePath = info.outputPath("bundle.querycast.zip");
  await download.saveAs(bundlePath);
  const bundle = readFileSync(bundlePath);
  expect(bundle.subarray(0, 2).toString()).toBe("PK");
  expect(bundle.includes(Buffer.from("PAR1"))).toBe(true);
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
  const image = page.locator("[data-widget-id] img");
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

  const id = reportId(page);
  const stored = (await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as StoredReport;
  expect(stored.report.dataSources.map((d) => [d.name, d.snapshot?.rowCount])).toEqual([["sales", 3], ["targets", 2]]);
  const files = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files`)).json()) as string[];
  expect(files).toEqual([expect.stringMatching(/^img_/)]);
  const { used } = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/data-sources`)).json()) as { used: Record<string, string> };
  expect(Object.keys(used).sort()).toEqual(stored.report.dataSources.map((d) => d.id).sort());
  await remote.close();
  writeFileSync(bundlePath, "");
});
