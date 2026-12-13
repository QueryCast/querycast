import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SAMPLE_CSV } from "./sampleCsv";

type WidgetSnap = { id: string; type?: string; urlName?: string };
type ReportSnap = { pages: { id: string; name: string; widgets: WidgetSnap[] }[] };
type W = {
  __qc: {
    doc: {
      getState(): {
        report: ReportSnap;
        loadReport(report: ReportSnap): void;
      };
    };
  };
};

const allPages = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages);

async function openSample(page: Page) {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
}

async function addWidget(page: Page, name: RegExp) {
  const before = (await allPages(page)).reduce((sum, p) => sum + p.widgets.length, 0);
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
  await expect.poll(async () => (await allPages(page)).reduce((sum, p) => sum + p.widgets.length, 0)).toBe(before + 1);
}

test("controls get unique URL names across pages, validate edits, warn on rename and undo in one step", async ({ page }) => {
  await openSample(page);

  await addWidget(page, /Dropdown/);
  const panel = page.getByRole("complementary", { name: "Properties" });
  const urlNameInput = panel.getByRole("textbox", { name: "URL name" });
  await expect(urlNameInput).toHaveValue("region");
  expect((await allPages(page))[0]!.widgets.at(-1)?.urlName).toBe("region");

  await page.getByRole("button", { name: "Add page" }).click();
  await addWidget(page, /Dropdown/);
  await expect(urlNameInput).toHaveValue("region_2");
  expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBe("region_2");

  for (const bad of ["my region", "Region", "a&b"]) {
    await urlNameInput.fill(bad);
    await urlNameInput.press("Enter");
    await expect(panel.getByRole("alert")).toBeVisible();
    expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBe("region_2");
  }

  await urlNameInput.fill("region");
  await urlNameInput.press("Enter");
  await expect(panel.getByRole("alert")).toContainText(/already/i);
  expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBe("region_2");

  await urlNameInput.fill("market");
  await expect(panel.getByRole("note")).toContainText("Links using ?region_2= will stop presetting this control");
  await urlNameInput.press("Enter");
  expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBe("market");
  await expect(panel.getByRole("note")).toContainText("Links using ?region_2= will stop presetting this control");

  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect(urlNameInput).toHaveValue("region_2");
  expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBe("region_2");
  await expect(panel.getByRole("note")).toHaveCount(0);
});

test("legacy reports without URL names open unchanged and allow naming without a rename warning", async ({ page }) => {
  await openSample(page);
  await addWidget(page, /Dropdown/);

  await page.evaluate(() => {
    const { doc } = (window as unknown as W).__qc;
    const legacy = structuredClone(doc.getState().report);
    for (const p of legacy.pages) {
      for (const w of p.widgets) delete w.urlName;
    }
    doc.getState().loadReport(legacy);
  });

  const legacyControl = (await allPages(page))[0]!.widgets.at(-1)!;
  expect(legacyControl.urlName).toBeUndefined();

  await page.locator(`[data-widget-id="${legacyControl.id}"]`).getByText("Region", { exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Properties" });
  const urlNameInput = panel.getByRole("textbox", { name: "URL name" });
  await expect(urlNameInput).toHaveValue("");
  await expect(panel.getByRole("note")).toHaveCount(0);

  await urlNameInput.fill("sales_region");
  await expect(panel.getByRole("note")).toHaveCount(0);
  await urlNameInput.press("Enter");
  expect((await allPages(page))[0]!.widgets.at(-1)?.urlName).toBe("sales_region");
  await expect(panel.getByRole("note")).toHaveCount(0);
});

test("changing a control's field updates auto-derived URL names in one undo step, preserves custom ones and leaves legacy controls unnamed", async ({ page }) => {
  await openSample(page);

  const panel = page.getByRole("complementary", { name: "Properties" });
  const fieldPicker = panel.getByRole("combobox", { name: "Control field" });
  const urlNameInput = panel.getByRole("textbox", { name: "URL name" });
  const pickField = async (label: string) => {
    await fieldPicker.click();
    await page.getByRole("option", { name: label, exact: true }).click();
  };

  await addWidget(page, /Dropdown/);
  await expect(urlNameInput).toHaveValue("region");
  await pickField("Country");
  await expect(urlNameInput).toHaveValue("country");
  expect((await allPages(page))[0]!.widgets.at(-1)?.urlName).toBe("country");

  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect(fieldPicker).toContainText("Region");
  await expect(urlNameInput).toHaveValue("region");
  expect((await allPages(page))[0]!.widgets.at(-1)?.urlName).toBe("region");

  await page.getByRole("button", { name: "Add page" }).click();
  await addWidget(page, /Dropdown/);
  await expect(urlNameInput).toHaveValue("region_2");
  await pickField("Country");
  await expect(urlNameInput).toHaveValue("country");
  await pickField("Region");
  await expect(urlNameInput).toHaveValue("region_2");

  await urlNameInput.fill("market");
  await urlNameInput.press("Enter");
  await expect(urlNameInput).toHaveValue("market");
  await pickField("Channel");
  await expect(urlNameInput).toHaveValue("market");
  expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBe("market");

  await page.evaluate(() => {
    const { doc } = (window as unknown as W).__qc;
    const legacy = structuredClone(doc.getState().report);
    for (const p of legacy.pages) {
      for (const w of p.widgets) delete w.urlName;
    }
    doc.getState().loadReport(legacy);
  });
  const legacyControl = (await allPages(page))[1]!.widgets.at(-1)!;
  await page.locator(`[data-widget-id="${legacyControl.id}"]`).getByText("Channel", { exact: true }).click();
  await expect(urlNameInput).toHaveValue("");
  await pickField("Category");
  await expect(urlNameInput).toHaveValue("");
  expect((await allPages(page))[1]!.widgets.at(-1)?.urlName).toBeUndefined();
});
