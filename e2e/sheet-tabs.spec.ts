import { expect, test, type Page } from "@playwright/test";
import { csvValues, installFakeGoogleClient, routeSheetsApi } from "./fakeGoogle";
import { openDataPanel } from "./sampleCsv";

type SheetRefShape = { id: string; gid?: string; range?: string; tabName?: string };
type Handle = {
  __qc: {
    serialize: () => string;
    doc: { getState: () => { report: { dataSources: { rowCount?: number; sheet?: SheetRefShape; fields: { sourceName: string }[] }[] } } };
  };
};
const sources = (page: Page) => page.evaluate(() => (window as unknown as Handle).__qc.doc.getState().report.dataSources);

const FILE = "1PrivTabsE2E";
const tabs = () => [
  { sheetId: 0, title: "Summary", values: csvValues("total\n30") },
  { sheetId: 1834, title: "Orders", values: csvValues("Q4 orders\nregion,revenue\nEMEA,100\nAPAC,50") },
  { sheetId: 92, title: "Archive", values: csvValues("region,revenue\nOLD,1") },
];
const requestedSheetIds = (calls: { method: string; body?: unknown }[]) =>
  calls
    .filter((c) => c.method === "POST")
    .map((c) => (c.body as { dataFilters: { gridRange: { sheetId: number } }[] }).dataFilters[0]!.gridRange.sheetId);

test("a private sheet's tab and range are picked when adding it, can be changed later, and survive a rename in Google", async ({
  page,
}) => {
  await installFakeGoogleClient(page, { id: FILE, name: "Pipeline" });
  let holdValues: Promise<void> | null = null;
  const google = await routeSheetsApi(page, { [FILE]: { tabs: tabs() } }, async ({ method }) => {
    if (method === "POST" && holdValues) await holdValues;
    return undefined;
  });

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByRole("button", { name: "Pick from Google Drive" }).click();

  await expect(page.getByText("Choose a tab")).toBeVisible();
  const tabChoice = page.getByRole("radiogroup", { name: "Tab" });
  await expect(tabChoice.getByRole("radio")).toHaveText(["Summary", "Orders", "Archive"]);
  await expect(tabChoice.getByRole("radio", { name: "Summary" })).toHaveAttribute("aria-checked", "true");
  await tabChoice.getByRole("radio", { name: "Orders" }).click();
  await page.getByLabel("Range (optional)").fill("a2:b");
  await page.getByRole("button", { name: "Add sheet" }).click();

  await expect(page.getByLabel("Data source name")).toHaveValue("Pipeline", { timeout: 30_000 });
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("APAC")).toBeVisible();
  let [source] = await sources(page);
  expect(source!.sheet).toEqual({ id: FILE, published: false, private: true, gid: "1834", tabName: "Orders", range: "A2:B" });
  expect(source!.fields.map((f) => f.sourceName)).toEqual(["region", "revenue"]);
  expect(source!.rowCount).toBe(2);
  expect(requestedSheetIds(google.calls)).toEqual([1834]);
  await expect(page.getByTestId("sheet-tab-current")).toHaveText("Orders · A2:B");

  await dialog.getByRole("button", { name: "Change tab" }).click();
  const editorTabs = dialog.getByRole("radiogroup", { name: "Tab" });
  await expect(editorTabs.getByRole("radio", { name: "Orders" })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByLabel("Range (optional)")).toHaveValue("A2:B");
  await editorTabs.getByRole("radio", { name: "Archive" }).click();
  await dialog.getByLabel("Range (optional)").fill("");
  let release!: () => void;
  holdValues = new Promise((resolve) => (release = resolve));
  await dialog.getByRole("button", { name: "Load tab" }).click();
  const loading = dialog.getByRole("button", { name: "Loading…" });
  await expect(loading).toBeDisabled();
  await dialog.getByRole("button", { name: "Loading…" }).click({ force: true });
  release();
  holdValues = null;
  await expect(dialog.getByRole("status").filter({ hasText: "Loaded “Archive”" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText("OLD")).toBeVisible();
  [source] = await sources(page);
  expect(source!.sheet).toEqual({ id: FILE, published: false, private: true, gid: "92", tabName: "Archive" });
  expect(requestedSheetIds(google.calls)).toEqual([1834, 92]);

  google.files[FILE]!.tabs = tabs().filter((t) => t.sheetId !== 1834);
  await dialog.getByRole("button", { name: "Change tab" }).click();
  google.files[FILE]!.tabs = tabs().filter((t) => t.sheetId !== 1834 && t.sheetId !== 0);
  await dialog.getByRole("radiogroup", { name: "Tab" }).getByRole("radio", { name: "Summary" }).click();
  await dialog.getByRole("button", { name: "Load tab" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Google could not find that tab or range.");
  expect((await sources(page))[0]!.sheet).toMatchObject({ gid: "92", tabName: "Archive" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  google.files[FILE]!.tabs = [{ sheetId: 92, title: "Archive 2023", values: csvValues("region,revenue\nOLD,1\nOLDER,2") }, ...tabs().slice(0, 1)];
  const panel = await openDataPanel(page);
  await panel.locator(".group").first().hover();
  await panel.getByRole("button", { name: "Refresh sheet" }).click();
  await expect.poll(async () => (await sources(page))[0]!.rowCount, { timeout: 30_000 }).toBe(2);
  expect(requestedSheetIds(google.calls).at(-1)).toBe(92);
});

test("a private sheet saved before tabs could be picked opens unchanged and loads its first tab", async ({ browser, baseURL }) => {
  const authorContext = await browser.newContext({ baseURL });
  const author = await authorContext.newPage();
  await installFakeGoogleClient(author, { id: "1LegacyE2E", name: "Legacy" });
  await routeSheetsApi(author, { "1LegacyE2E": { tabs: [{ sheetId: 0, title: "Only", values: csvValues("region,revenue\nEMEA,7") }] } });
  await author.goto("/");
  await author.getByRole("button", { name: "New report" }).click();
  await author.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await author.getByRole("button", { name: "Pick from Google Drive" }).click();
  await expect(author.getByLabel("Data source name")).toHaveValue("Legacy", { timeout: 30_000 });
  const saved = JSON.parse(await author.evaluate(() => (window as unknown as Handle).__qc.serialize())) as {
    dataSources: { sheet: SheetRefShape; snapshot?: unknown }[];
  };
  expect(saved.dataSources[0]!.sheet).toMatchObject({ gid: "0", tabName: "Only" });
  delete saved.dataSources[0]!.snapshot;
  delete saved.dataSources[0]!.sheet.gid;
  delete saved.dataSources[0]!.sheet.tabName;
  await authorContext.close();

  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await installFakeGoogleClient(page, { id: "1LegacyE2E", name: "Legacy" });
  const google = await routeSheetsApi(page, {
    "1LegacyE2E": {
      tabs: [
        { sheetId: 5, title: "Current", values: csvValues("region,revenue\nAPAC,99") },
        { sheetId: 0, title: "Only", values: csvValues("region,revenue\nEMEA,7") },
      ],
    },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page
    .locator("header input[type=file]")
    .setInputFiles({ name: "legacy.querycast.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(saved)) });
  await page.getByRole("button", { name: /Sign in to (fetch|refresh)/ }).first().click();
  const panel = await openDataPanel(page);
  await panel.locator(".group").first().hover();
  await panel.getByRole("button", { name: "Edit fields" }).click();
  await expect(page.getByRole("dialog").getByText("APAC")).toBeVisible({ timeout: 30_000 });
  expect(requestedSheetIds(google.calls)).toEqual([5]);
  expect((await sources(page))[0]!.sheet).toEqual({ id: "1LegacyE2E", published: false, private: true });
  await expect(page.getByTestId("sheet-tab-current")).toHaveText("First tab · whole tab");
  await context.close();
});
