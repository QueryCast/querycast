import { expect, test, type Page } from "@playwright/test";

import type { useDocumentStore } from "../src/document/store";

type Handle = {
  doc: { getState(): Pick<ReturnType<typeof useDocumentStore.getState>, "updateWidget"> & { report: { pages: { widgets: { id: string }[] }[] } } };
  ui: { getState(): { filters: Record<string, unknown> } };
};
type W = { __qc: Handle };

const filters = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.ui.getState().filters);

const CSV = [
  "Product,Link,Photo,Revenue,Margin",
  "Widget,https://shop.test/widget,https://img.test/widget.png,$1234.50,12.5%",
  "Gadget,https://shop.test/gadget,https://img.test/gadget.png,$10.00,50%",
  "Doohickey,https://shop.test/doohickey,https://img.test/doohickey.png,$20.00,5%",
  "Gizmo,https://shop.test/gizmo,https://img.test/missing.png,$30.00,1%",
  "Trap,javascript:alert(1),https://img.test/trap.png,$40.00,2%",
].join("\n");

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("URL and image fields link and show thumbnails without cross-filtering; currency and percent infer from a Sheets export", async ({ page, context }) => {
  await context.route("https://img.test/**", (route) =>
    route.request().url().endsWith("missing.png") ? route.fulfill({ status: 404 }) : route.fulfill({ contentType: "image/png", body: PIXEL }),
  );
  await context.route("https://shop.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>Shop</title>" }));

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({ name: "products.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });

  await expect(page.getByLabel("Type for Revenue")).toHaveValue("currency", { timeout: 20_000 });
  await expect(page.getByLabel("Type for Margin")).toHaveValue("percent");
  await expect(page.getByLabel("Type for Link")).toHaveValue("url");
  await expect(page.getByLabel("Type for Photo")).toHaveValue("image");
  await page.getByLabel("Description for Revenue").fill("Gross revenue in US dollars");
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Table/ }).click();
  const tableId = await page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets.at(-1)!.id);
  await page.evaluate((id) => {
    (window as unknown as W).__qc.doc.getState().updateWidget(id, (w) => {
      w.query.dimensions = [{ fieldId: "product" }, { fieldId: "link" }, { fieldId: "photo" }];
      w.query.metrics = [{ fieldId: "revenue", agg: "sum" }, { fieldId: "margin", agg: "avg" }];
      w.query.sort = [{ column: "d0", dir: "asc" }];
    });
  }, tableId);

  const table = page.getByRole("table");
  await expect(table.getByText("$1,234.50", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(table.getByText("12.5%", { exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: /Revenue/ })).toHaveAttribute("title", /Gross revenue in US dollars/);

  const link = table.getByRole("link", { name: "shop.test/widget" });
  await expect(link).toHaveAttribute("href", "https://shop.test/widget");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect(table.getByText("javascript:alert(1)", { exact: true })).toBeVisible();
  await expect(table.getByRole("link", { name: /javascript/ })).toHaveCount(0);

  await expect(table.getByRole("img", { name: "Widget" })).toBeVisible();
  await expect(table.getByRole("img", { name: "Gizmo (image unavailable)" })).toBeVisible();

  await page.getByRole("button", { name: "View", exact: true }).click();
  const popup = context.waitForEvent("page");
  await table.getByRole("link", { name: "shop.test/gadget" }).click();
  expect((await popup).url()).toBe("https://shop.test/gadget");
  expect(await filters(page)).toEqual({});
  const imagePopup = context.waitForEvent("page");
  const thumbnail = table.getByRole("link").filter({ has: page.getByRole("img", { name: "Widget" }) });
  await expect(thumbnail).toHaveAttribute("href", "https://img.test/widget.png");
  await thumbnail.click();
  expect((await imagePopup).url()).toBe("https://img.test/widget.png");
  expect(await filters(page)).toEqual({});
  await table.getByText("Doohickey", { exact: true }).click();
  await expect.poll(async () => Object.keys(await filters(page)).length).toBe(1);
});
