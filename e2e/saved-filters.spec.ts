import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, type CsvUpload } from "./sampleCsv";

const REGIONS_CSV: CsvUpload = {
  name: "regions.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("region,revenue\nNorth,100\nSouth,200\nEast,300\n"),
};

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

function panelSection(page: Page, title: string) {
  return page.locator("aside section", { has: page.locator("h3", { hasText: title }) });
}

test("chart-level exclude filter removes matching rows and undoes in one step", async ({ page }) => {
  await openReportWithCsv(page, REGIONS_CSV);

  await addWidget(page, /Table/);
  const table = page.getByRole("table");
  await expect(table.getByText("North", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(table.getByText("South", { exact: true })).toBeVisible();
  await expect(table.getByText("East", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Data" }).click();
  const filtersSection = panelSection(page, "Filters");
  await filtersSection.getByRole("button", { name: "Add a filter" }).click();
  await page.getByRole("option", { name: "Create filter…" }).click();

  const dialog = page.getByRole("dialog", { name: "New filter" });
  await expect(dialog).toBeVisible();
  const saveButton = dialog.getByRole("button", { name: "Save", exact: true });
  await expect(saveButton).toBeDisabled();

  await dialog.getByLabel("Name").fill("Not North");
  await dialog.getByRole("radio", { name: "Exclude" }).click();

  await dialog.getByRole("combobox", { name: "Condition 1 operator" }).click();
  await page.getByRole("option", { name: "Matches regex" }).click();
  await dialog.getByLabel("Condition 1 value").fill("[unclosed");
  await expect(dialog.getByRole("alert")).toContainText(/Invalid regular expression/);
  await expect(saveButton).toBeDisabled();

  await dialog.getByRole("combobox", { name: "Condition 1 operator" }).click();
  await page.getByRole("option", { name: "Equals" }).click();
  await dialog.getByRole("button", { name: "Condition 1 values" }).click();
  await page.getByRole("option", { name: /^North/ }).click();
  await page.keyboard.press("Escape");

  await expect(saveButton).toBeEnabled();
  await saveButton.click();
  await expect(dialog).toHaveCount(0);

  await expect(filtersSection.getByText("Not North", { exact: true })).toBeVisible();
  await expect(filtersSection.getByText("Exclude", { exact: true })).toBeVisible();
  await expect(filtersSection.getByRole("button", { name: "Edit filter Not North" })).toBeVisible();
  await expect(filtersSection.getByRole("button", { name: "Remove filter Not North" })).toBeVisible();

  await expect(table.getByText("North", { exact: true })).toHaveCount(0);
  await expect(table.getByText("South", { exact: true })).toBeVisible();
  await expect(table.getByText("East", { exact: true })).toBeVisible();

  await page.keyboard.press("Control+z");
  await expect(table.getByText("North", { exact: true })).toBeVisible();
  await expect(filtersSection.getByText("Not North", { exact: true })).toHaveCount(0);
});

test("page-level filter affects charts on its page and not charts on another page", async ({ page }) => {
  await openReportWithCsv(page, REGIONS_CSV);

  await addWidget(page, /Table/);
  const table1 = page.getByRole("table");
  await expect(table1.getByText("North", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(table1.getByText("South", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Add page" }).click();
  await expect(page.getByRole("tab", { name: "Page 2" })).toHaveAttribute("aria-selected", "true");
  await addWidget(page, /Table/);
  const table2 = page.getByRole("table");
  await expect(table2.getByText("North", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(table2.getByText("South", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Page 1" }).click();
  await expect(page.getByRole("heading", { name: "Page filters" })).toBeVisible();

  const pageFilters = panelSection(page, "Page filters");
  await pageFilters.getByRole("button", { name: "Add a filter" }).click();
  await page.getByRole("option", { name: "Create filter…" }).click();

  const dialog = page.getByRole("dialog", { name: "New filter" });
  await dialog.getByLabel("Name").fill("North only");
  await dialog.getByRole("button", { name: "Condition 1 values" }).click();
  await page.getByRole("option", { name: /^North/ }).click();
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await expect(table1.getByText("North", { exact: true })).toBeVisible();
  await expect(table1.getByText("South", { exact: true })).toHaveCount(0);
  await expect(table1.getByText("East", { exact: true })).toHaveCount(0);

  await page.getByRole("tab", { name: "Page 2" }).click();
  await expect(table2.getByText("North", { exact: true })).toBeVisible();
  await expect(table2.getByText("South", { exact: true })).toBeVisible();
  await expect(table2.getByText("East", { exact: true })).toBeVisible();
});

test("deleting an in-use filter from Manage filters asks for confirmation and detaches it", async ({ page }) => {
  await openReportWithCsv(page, REGIONS_CSV);

  await addWidget(page, /Table/);
  const table = page.getByRole("table");
  await expect(table.getByText("North", { exact: true })).toBeVisible({ timeout: 20_000 });

  const filtersSection = panelSection(page, "Filters");
  await filtersSection.getByRole("button", { name: "Add a filter" }).click();
  await page.getByRole("option", { name: "Create filter…" }).click();

  const editor = page.getByRole("dialog", { name: "New filter" });
  await editor.getByLabel("Name").fill("Not North");
  await editor.getByRole("radio", { name: "Exclude" }).click();
  await editor.getByRole("button", { name: "Condition 1 values" }).click();
  await page.getByRole("option", { name: /^North/ }).click();
  await page.keyboard.press("Escape");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(table.getByText("North", { exact: true })).toHaveCount(0);

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  const manage = panelSection(page, "Manage filters");
  await expect(manage.getByText("Not North", { exact: true })).toBeVisible();
  await expect(manage.getByText("1 chart", { exact: true })).toBeVisible();

  await manage.getByRole("button", { name: "Delete filter Not North" }).click();
  const confirm = page.getByRole("dialog", { name: /Delete filter “Not North”/ });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("1 chart");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(table.getByText("North", { exact: true })).toHaveCount(0);

  await manage.getByRole("button", { name: "Delete filter Not North" }).click();
  await confirm.getByRole("button", { name: "Delete filter", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(manage.getByText("Not North", { exact: true })).toHaveCount(0);
  await expect(table.getByText("North", { exact: true })).toBeVisible();
});

test("control with a broken saved filter shows an in-place error instead of spinning", async ({ page }) => {
  await openReportWithCsv(page, REGIONS_CSV);

  await addWidget(page, /Dropdown/);

  type QcDoc = {
    report: {
      dataSources: { id: string; fields: { id: string; name: string; sourceName: string }[] }[];
      pages: { id: string; widgets: { id: string; type?: string }[] }[];
    };
    addSavedFilter(filter: unknown, attachTo?: unknown): void;
    replaceFields(dsId: string, fields: unknown[]): void;
  };
  type W = { __qc: { doc: { getState(): QcDoc } } };

  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets.some((w) => w.type === "dropdown"),
      ),
    )
    .toBe(true);

  const { dropdownId, dsId, revenueFieldId } = await page.evaluate(() => {
    const state = (window as unknown as W).__qc.doc.getState();
    const ds = state.report.dataSources[0]!;
    const rev = ds.fields.find((f) => f.sourceName === "revenue")!;
    const dd = state.report.pages[0]!.widgets.find((w) => w.type === "dropdown")!;
    state.addSavedFilter(
      {
        id: "f_broken_ctrl",
        name: "High revenue",
        dataSourceId: ds.id,
        mode: "include",
        match: "all",
        conditions: [{ fieldId: rev.id, op: "gt", value: 100 }],
      },
      { level: "widget", widgetId: dd.id },
    );
    return { dropdownId: dd.id, dsId: ds.id, revenueFieldId: rev.id };
  });

  const dropdown = page.locator(`[data-widget-id="${dropdownId}"]`);
  await expect(dropdown).toBeVisible();

  await dropdown.locator(".qc-control-trigger").click();
  await expect(page.getByRole("option", { name: /^South/ })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("option", { name: /^North/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.evaluate(
    ([id, badFieldId]) => {
      const state = (window as unknown as W).__qc.doc.getState();
      const ds = state.report.dataSources.find((d) => d.id === id)!;
      state.replaceFields(
        id!,
        ds.fields.filter((f) => f.id !== badFieldId),
      );
    },
    [dsId, revenueFieldId],
  );

  const alert = dropdown.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Filter “High revenue” uses a field that no longer exists");
});
