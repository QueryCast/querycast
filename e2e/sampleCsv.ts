import { expect, type Locator, type Page } from "@playwright/test";

export type CsvUpload = { name: string; mimeType: string; buffer: Buffer };

// Compact 24-row dataset matching the sample data's 9 columns (3 regions x 8 rows, 18 country pairs, 2022–2024).
const TINY_SAMPLE_ROWS = [
  "date,region,country,product,category,channel,units,revenue,returned",
  "2024-12-30,APAC,Japan,Standing Desk,Office,Online,20,10980.00,false",
  "2024-12-20,APAC,Japan,Ergonomic Chair,Office,Online,15,5985.00,true",
  "2024-06-15,APAC,Australia,Robot Vacuum,Home,Retail,12,3948.00,false",
  "2023-11-15,APAC,India,Smart Watch,Electronics,Marketplace,10,1990.00,false",
  "2023-08-15,APAC,Singapore,Espresso Machine,Home,Online,8,1992.00,false",
  "2023-05-15,APAC,South Korea,Camping Tent,Outdoor,Wholesale,6,1734.00,true",
  "2023-02-15,APAC,New Zealand,Trail Backpack,Outdoor,Partner,4,476.00,false",
  "2022-07-10,APAC,Australia,Wireless Earbuds,Electronics,Online,3,177.00,false",
  "2024-12-22,EMEA,Germany,Standing Desk,Office,Online,14,7686.00,false",
  "2024-12-10,EMEA,France,Ergonomic Chair,Office,Retail,11,4389.00,true",
  "2024-04-18,EMEA,United Kingdom,Robot Vacuum,Home,Online,9,2961.00,false",
  "2023-11-20,EMEA,Spain,Smart Watch,Electronics,Wholesale,7,1393.00,false",
  "2023-08-20,EMEA,Italy,Air Purifier,Home,Marketplace,5,695.00,false",
  "2023-05-20,EMEA,Poland,Hiking Boots,Outdoor,Partner,4,636.00,true",
  "2023-02-20,EMEA,Germany,Bluetooth Speaker,Electronics,Online,3,237.00,false",
  "2022-09-12,EMEA,France,Desk Lamp,Home,Retail,2,90.00,false",
  "2024-12-27,Americas,United States,Standing Desk,Office,Online,13,7137.00,false",
  "2024-11-15,Americas,Canada,Ergonomic Chair,Office,Retail,10,3990.00,true",
  "2024-03-22,Americas,Brazil,Espresso Machine,Home,Online,8,1992.00,false",
  "2023-10-12,Americas,Mexico,Camping Tent,Outdoor,Marketplace,6,1734.00,false",
  "2023-07-14,Americas,Argentina,Hiking Boots,Outdoor,Wholesale,5,795.00,false",
  "2023-04-16,Americas,Chile,Monitor Arm,Office,Partner,4,356.00,true",
  "2023-01-19,Americas,United States,Webcam HD,Electronics,Online,2,98.00,false",
  "2022-05-08,Americas,Canada,Water Bottle,Outdoor,Online,1,25.00,false",
];

export const TINY_SAMPLE_EMEA_COUNT = 8;

export const TINY_SAMPLE_CSV: CsvUpload = {
  name: "sales-sample.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(TINY_SAMPLE_ROWS.join("\n") + "\n"),
};

export const TINY_SALES_CSV: CsvUpload = {
  name: "sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("region,revenue\nAPAC,10\nEMEA,20\nAmericas,30\n"),
};

export const csvInput = (page: Page): Locator => page.getByLabel("Choose CSV files");

export async function openDataPanel(page: Page): Promise<Locator> {
  const panel = page.getByTestId("data-panel");
  if (!(await panel.isVisible())) await page.locator("[data-data-menu]").click();
  await expect(panel).toBeVisible();
  return panel;
}

export async function expectInDataPanel(page: Page, text: string | RegExp, timeout = 30_000): Promise<void> {
  const panel = await openDataPanel(page);
  await expect(panel.getByText(text).first()).toBeVisible({ timeout });
  await page.locator("[data-data-menu]").click();
  await expect(panel).toHaveCount(0);
}

export async function clickDataSourceAction(page: Page, name: string): Promise<void> {
  const panel = await openDataPanel(page);
  await panel.locator(".group").first().hover();
  await panel.getByRole("button", { name, exact: true }).click();
}

export async function openReportWithCsv(page: Page, file: CsvUpload = TINY_SAMPLE_CSV) {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await csvInput(page).setInputFiles(file);
  const close = page.getByRole("button", { name: "Close", exact: true });
  await expect(close).toBeVisible({ timeout: 30_000 });
  await close.click();
  await expect(page.getByRole("button", { name: "Add", exact: true }).first()).toBeEnabled({ timeout: 20_000 });
}
