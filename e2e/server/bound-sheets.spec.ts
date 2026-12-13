import { expect, test } from "@playwright/test";
import { csvValues } from "../fakeGoogle";
import { openDataPanel } from "../sampleCsv";
import { apiAs, boundReport, connectGoogle, freshPage, google, installGoogleBrowser, person, signIn, viewLink } from "../googleServer";

const NEWER = csvValues("region,revenue\nEMEA,75\nAPAC,10\nLATAM,30");
const uniqueFile = (prefix: string, who: { googleSub: string }) => `${prefix}${who.googleSub.replace(/[^A-Za-z0-9]/g, "")}`;

test("an author adds a private sheet: the server binds it and keeps its data; a view link opens the server's snapshot", async ({ page, browser }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = uniqueFile("1AddE2E", ada);
  const values = csvValues("region,revenue\nAPAC,10\nEMEA,20");
  await google.setSheet(FILE, 7, values);
  await installGoogleBrowser(page, ada, { picked: { id: FILE, name: "Pipeline" }, files: { [FILE]: { tabs: [{ sheetId: 7, title: "Q1", values }] } } });
  await signIn(page, ada);

  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  const id = decodeURIComponent(new URL(page.url()).pathname.slice(3));
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByRole("button", { name: "Pick from Google Drive" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Data source name")).toHaveValue("Pipeline", { timeout: 30_000 });
  await expect(dialog.getByRole("button", { name: "Refresh now" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByRole("checkbox", { name: "Keep data up to date" })).toBeChecked();
  const view = (await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as { report: { dataSources: { id: string }[] }; bindings: Record<string, { snapshot: { asOf: string; rowCount: number } }> };
  const dsId = view.report.dataSources[0]!.id;
  expect(view.bindings[dsId]!.snapshot.rowCount).toBe(2);

  const link = await viewLink(api, id);
  const viewer = await freshPage(browser);
  await viewer.page.route(/^https:\/\/(accounts|apis|sheets)\.google(apis)?\.com\//, (route) => route.abort());
  await viewer.page.goto(link);
  const badge = viewer.page.locator("[data-snapshot-badge]");
  await expect(badge).toContainText("Data as of", { timeout: 30_000 });
  await expect(badge.locator("time")).toHaveAttribute("datetime", view.bindings[dsId]!.snapshot.asOf);
  await viewer.close();
});

test("Refresh now runs once on the server, shows it running, then says how it went", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = uniqueFile("1RefreshNowE2E", ada);
  const { id } = await boundReport(api, { name: "Refresh now", fileId: FILE, sources: [{ id: "ds1", sheetId: 7 }] });
  await installGoogleBrowser(page, ada);
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);
  const panel = await openDataPanel(page);
  await expect(panel.getByText("2 rows").first()).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /^region$/i }).first().click();
  const dialog = page.getByRole("dialog");

  await google.setSheet(FILE, 7, NEWER);
  await google.ageBindings(61, id); // past the cooldown of the bind's own first refresh
  const before = await google.fetches(FILE);
  await google.hold("fetch", FILE);
  await dialog.getByRole("button", { name: "Refresh now" }).click();
  const running = dialog.getByRole("button", { name: "Refreshing…" });
  await expect(running).toBeDisabled();
  await running.click({ force: true });
  await google.started("fetch", FILE);
  await google.release("fetch", FILE);
  await expect(dialog.getByRole("status").filter({ hasText: "Refreshed · 3 rows" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByRole("button", { name: "Refresh now" })).toBeEnabled();
  await expect(page.getByText("3 rows").first()).toBeVisible();
  expect((await google.fetches(FILE)) - before).toBe(1);

  await dialog.getByRole("button", { name: "Refresh now" }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Refreshed less than a minute ago" })).toBeVisible();
});

test("an editor sets a bound source's data freshness: saved on the binding, no undo step, with the status line", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const { id } = await boundReport(api, { name: "Freshness", fileId: uniqueFile("1FreshnessE2E", ada), sources: [{ id: "ds1", sheetId: 7 }] });
  await installGoogleBrowser(page, ada);
  let held: Promise<void> = Promise.resolve();
  const patches: unknown[] = [];
  await page.route(`**/api/reports/${encodeURIComponent(id)}/bindings/ds1`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    patches.push(route.request().postDataJSON());
    await held;
    await route.continue();
  });
  const reportPuts: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "PUT" && req.url().includes(`/api/reports/${encodeURIComponent(id)}?`)) reportPuts.push(req.url());
  });
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);
  const panel = await openDataPanel(page);
  await expect(panel.getByText("2 rows").first()).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /^region$/i }).first().click();
  const dialog = page.getByRole("dialog");

  const keep = dialog.getByRole("checkbox", { name: "Keep data up to date" });
  await expect(keep).toBeChecked();
  const freshness = dialog.getByRole("combobox", { name: "Data freshness" });
  await expect(freshness).toHaveText(/1 hour/);
  const statusLine = dialog.getByTestId("freshness-status");
  await expect(statusLine).toHaveText(/^Last refreshed .+ · next after .+ when someone views$/);

  let answer!: () => void;
  held = new Promise((resolve) => (answer = resolve));
  await freshness.click();
  await page.getByRole("option", { name: "Daily" }).click();
  await expect(dialog.getByText("Saving…")).toBeVisible();
  await expect(keep).toBeDisabled();
  answer();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(freshness).toHaveText(/Daily/);

  held = Promise.resolve();
  await keep.uncheck();
  await expect(statusLine).toHaveText(/· manual only: updates when someone uses Refresh now$/);
  await expect(freshness).toBeDisabled();
  await keep.check();
  await expect(freshness).toHaveText(/Daily/);
  await expect(freshness).toBeEnabled();
  expect(patches).toEqual([{ freshnessSeconds: 86_400 }, { freshnessSeconds: null }, { freshnessSeconds: 86_400 }]);
  const saved = (await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as { bindings: Record<string, { freshnessSeconds: number | null }> };
  expect(saved.bindings.ds1!.freshnessSeconds).toBe(86_400);
  await expect(page.getByRole("button", { name: /^Undo/ })).toBeDisabled();
  expect(reportPuts).toEqual([]);
});

test("a view after the data expires refreshes on the server and shows New data available; Update keeps control values and the page", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = uniqueFile("1PillE2E", ada);
  const { id } = await boundReport(api, {
    name: "Pill",
    fileId: FILE,
    sources: [{ id: "ds1", sheetId: 7 }],
    pages: (empty) => [
      { ...empty[0]!, name: "Overview" },
      {
        id: "page_details",
        name: "Details",
        widgets: [
          {
            id: "w_region",
            type: "dropdown",
            dataSourceId: "ds1",
            layout: { x: 0, y: 0, w: 6, h: 2 },
            query: { dimensions: [{ fieldId: "ds1_region" }], metrics: [], filters: [], sort: [] },
            style: { title: "Region" },
          },
          {
            id: "w_revenue",
            type: "scorecard",
            dataSourceId: "ds1",
            layout: { x: 0, y: 3, w: 6, h: 4 },
            query: { dimensions: [], metrics: [{ fieldId: "ds1_revenue", agg: "sum" }], filters: [], sort: [] },
            style: { title: "Revenue", numberFormat: "integer" },
          },
        ],
      } as never,
    ],
  });
  const link = await viewLink(api, id);
  await google.setSheet(FILE, 7, NEWER);
  await google.ageBindings(3601, id);
  await google.hold("fetch", FILE);

  await page.goto(link);
  const asOf = page.locator("[data-snapshot-badge] time");
  await expect(asOf).toHaveAttribute("datetime", /.+/, { timeout: 30_000 });
  const oldAsOf = await asOf.getAttribute("datetime");
  await google.started("fetch", FILE);

  await page.getByRole("tab", { name: "Details" }).click();
  const scorecard = page.locator('[data-widget-id="w_revenue"]');
  await expect(scorecard).toContainText("30", { timeout: 30_000 });
  await page.getByRole("button", { name: /region: All/i }).click();
  await page.getByRole("option", { name: /EMEA/ }).click();
  await expect(scorecard).toContainText("20", { timeout: 15_000 });

  await google.release("fetch", FILE);
  const pill = page.getByTestId("new-data-pill");
  await expect(pill).toBeVisible({ timeout: 20_000 });
  await expect(pill).toContainText("New data available");
  await expect(scorecard).toContainText("20");
  await expect(asOf).toHaveAttribute("datetime", oldAsOf!);

  const status = (await (await api.get(`/api/reports/${encodeURIComponent(id)}/bindings/status`)).json()) as { bindings: Record<string, { hash: string }> };
  const newHash = status.bindings.ds1!.hash;
  let releaseBlob!: () => void;
  const blobHeld = new Promise<void>((resolve) => (releaseBlob = resolve));
  let downloads = 0;
  await page.route(`**/api/blobs/${newHash}*`, async (route) => {
    downloads++;
    await blobHeld;
    await route.continue();
  });
  await pill.getByRole("button", { name: "Update" }).click();
  const updating = pill.getByRole("button", { name: "Updating…" });
  await expect(updating).toBeDisabled();
  await updating.click({ force: true });
  releaseBlob();
  await expect(pill).toContainText(/^Updated to /, { timeout: 15_000 });
  expect(downloads).toBe(1);

  await expect(page.getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: /region: EMEA/i })).toBeVisible();
  await expect(scorecard).toContainText("75", { timeout: 15_000 });
  await expect(asOf).not.toHaveAttribute("datetime", oldAsOf!);
});

test("when the view's refresh finds the sheet unchanged, no pill appears and the editor stops saying 'refreshing now'", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = uniqueFile("1UnchangedE2E", ada);
  const { id } = await boundReport(api, { name: "Unchanged", fileId: FILE, sources: [{ id: "ds1", sheetId: 7 }] });
  await google.ageBindings(3601, id);
  await installGoogleBrowser(page, ada);
  await google.hold("fetch", FILE);
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);
  const panel = await openDataPanel(page);
  await expect(panel.getByText("2 rows").first()).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /^region$/i }).first().click();
  const statusLine = page.getByRole("dialog").getByTestId("freshness-status");
  await expect(statusLine).toHaveText(/^Last refreshed .+ · refreshing now$/);

  await google.release("fetch", FILE);
  await expect(statusLine).not.toContainText("refreshing now", { timeout: 20_000 });
  await expect(page.getByTestId("new-data-pill")).toHaveCount(0);
});
