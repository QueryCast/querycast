import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { csvValues } from "../fakeGoogle";
import { expectInDataPanel, openDataPanel } from "../sampleCsv";
import { apiAs, boundReport, connectGoogle, freshPage, google, installGoogleBrowser, person, refreshNow, signIn, viewLink, type Person } from "../googleServer";

const NEWER = csvValues("region,revenue\nEMEA,75\nAPAC,10\nLATAM,30");
const uniqueFile = (prefix: string, who: { googleSub: string }) => `${prefix}${who.googleSub.replace(/[^A-Za-z0-9]/g, "")}`;

async function openGoogleConnection(page: Page, who: Person) {
  await page.getByRole("button", { name: `Account: ${who.email}` }).click();
  await page.getByRole("menu", { name: "Account" }).getByRole("menuitem", { name: "Google connection…" }).click();
  return page.getByRole("dialog", { name: "Google connection" });
}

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
  const view = (await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as {
    report: { dataSources: { id: string }[] };
    bindings: Record<string, { snapshot: { asOf: string; rowCount: number } }>;
  };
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

test("Refresh now runs once on the server, shows it running, then enforces cooldown", async ({ page }) => {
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
  await google.ageBindings(61, id);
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

test("a stale view refreshes in the background and updates the view link while keeping control values and the page", async ({ page }) => {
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

  const blobs: string[] = [];
  page.on("request", (request) => void (request.url().includes("/api/blobs/") && blobs.push(request.url())));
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
  await expect(scorecard).toContainText("75", { timeout: 20_000 });
  await expect(asOf).not.toHaveAttribute("datetime", oldAsOf!);
  expect(blobs).toEqual([]);
  await expect(page.getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: /region: EMEA/i })).toBeVisible();
});

test("Disconnect Google revokes the connection while keeping snapshots; a copy asks to Reconnect and rebinds cleanly", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = uniqueFile("1LifecycleE2E", ada);
  const { id } = await boundReport(api, { name: `Original ${ada.googleSub}`, fileId: FILE, sources: [{ id: "ds1", sheetId: 7 }] });
  const duplicated = await api.post(`/api/reports/${encodeURIComponent(id)}/duplicate`);
  expect(duplicated.status()).toBe(201);
  const copy = (await duplicated.json()) as { id: string };

  const browserGoogle = await installGoogleBrowser(page, ada);
  await signIn(page, ada, `/r/${encodeURIComponent(copy.id)}`);
  await expect((await openDataPanel(page)).getByText("2 rows").first()).toBeVisible({ timeout: 30_000 });
  const sidebar = page.getByTestId("sidebar-reconnect");
  await expect(sidebar).toContainText("Not connected");

  await google.hold("fetch", FILE);
  await sidebar.getByRole("button", { name: "Reconnect" }).click();
  await expect(sidebar.getByRole("button", { name: "Reconnecting…" })).toBeDisabled();
  await google.started("fetch", FILE);
  await google.release("fetch", FILE);
  await expect(page.getByTestId("sidebar-reconnected")).toHaveText("Reconnected", { timeout: 30_000 });
  expect(browserGoogle.signInWindows).toBe(0);
  const rebound = (await (await api.get(`/api/reports/${encodeURIComponent(copy.id)}`)).json()) as { bindings: Record<string, object> };
  expect(Object.keys(rebound.bindings)).toEqual(["ds1"]);

  // Disconnecting revokes at Google, drops bindings, and keeps snapshots.
  const dialog = await openGoogleConnection(page, ada);
  await expect(dialog.getByTestId("google-connected-account")).toContainText(ada.email);
  await google.hold("revoke", ada);
  await dialog.getByRole("button", { name: "Disconnect Google" }).click();
  const confirm = page.getByRole("dialog", { name: "Disconnect Google" });
  await confirm.getByRole("button", { name: "Disconnect Google" }).click();
  await expect(confirm.getByRole("button", { name: "Disconnecting…" })).toBeDisabled();
  await google.started("revoke", ada);
  await google.release("revoke", ada);
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Connect Google" })).toBeVisible();
  const stored = (await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as {
    bindings: object;
    report: { dataSources: { snapshot?: { rowCount: number } }[] };
  };
  expect(stored.bindings).toEqual({});
  expect(stored.report.dataSources[0]!.snapshot).toMatchObject({ rowCount: 2 });
});

test("library dots and Google connection deep-link to broken sources; replacing the account marks bindings broken", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = uniqueFile("1BrokenE2E", ada);
  const { id, report } = await boundReport(api, {
    name: `Sales ${ada.googleSub}`,
    fileId: FILE,
    sources: [
      { id: "ds1", name: "Orders", sheetId: 7 },
      { id: "ds2", name: "Targets", sheetId: 8 },
    ],
  });
  await google.deleteSheet(FILE, 8);
  expect(await refreshNow(api, id, "ds2")).toMatchObject({ status: 404, body: { reason: "not_found" } });

  const work = { email: `work-${ada.email}`, googleSub: `${ada.googleSub}-work` };
  const browserGoogle = await installGoogleBrowser(page, ada);
  await signIn(page, ada);
  const row = page.locator("li").filter({ has: page.locator(`a[href="/r/${encodeURIComponent(id)}"]`) });
  await expect(row.getByTestId("library-broken-dot")).toBeVisible();

  const dialog = await openGoogleConnection(page, ada);
  const brokenLink = dialog.getByTestId("google-broken-sources").getByRole("link").first();
  await expect(brokenLink).toContainText(`${report.name} · Targets`);
  await brokenLink.click();
  await expect(page).toHaveURL(new RegExp(`/r/${id}$`));
  const editor = page.getByRole("dialog");
  await expect(editor.getByRole("textbox", { name: "Data source name" })).toHaveValue("Targets");
  await expect(editor.getByRole("button", { name: "Pick it again" })).toBeVisible();
  await editor.getByRole("button", { name: "Close", exact: true }).click();

  // Replacing the Google account breaks all bindings owned by the old account.
  browserGoogle.account = work;
  const connDialog = await openGoogleConnection(page, ada);
  await connDialog.getByRole("button", { name: "Use another account" }).click();
  const confirm = page.getByRole("dialog", { name: "Replace Google account?" });
  await google.hold("revoke", ada);
  await confirm.getByRole("button", { name: /Replace Google account/ }).click();
  await expect(confirm.getByRole("button", { name: "Replacing…" })).toBeDisabled();
  await google.started("revoke", ada);
  await google.release("revoke", ada);
  await expect(confirm).toHaveCount(0);
  await expect(connDialog.getByTestId("google-connected-account")).toContainText(work.email);
  await expect(connDialog.getByTestId("google-broken-sources").getByRole("link")).toHaveCount(2);
});

test("an expired connection shows the failure banner and lets the owner Reconnect from the data source dialog", async ({ page }) => {
  const FILE = `1ExpiredOwnerE2E${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const { id } = await boundReport(api, { name: "Expired", fileId: FILE, sources: [{ id: "ds1", sheetId: 7 }] });
  await google.expire(ada);
  expect(await refreshNow(api, id, "ds1")).toMatchObject({ status: 409, body: { reason: "invalid_grant" } });

  const browserGoogle = await installGoogleBrowser(page, ada);
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(page, "2 rows");
  const banner = page.getByRole("region", { name: "Notifications" });
  await expect(banner).toContainText("1 data source can't refresh");
  await banner.getByRole("button", { name: /^Open / }).click();

  const dialog = page.getByRole("dialog");
  const failure = dialog.getByTestId("refresh-failure");
  await expect(failure).toContainText("Google connection expired");
  await google.hold("fetch", FILE);
  await failure.getByRole("button", { name: "Reconnect" }).click();
  await expect(dialog.getByRole("button", { name: "Reconnecting…" })).toBeDisabled();
  await google.started("fetch", FILE);
  await google.release("fetch", FILE);
  await expect(dialog.getByRole("status").filter({ hasText: "Reconnected" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByTestId("refresh-failure")).toHaveCount(0);
  expect(browserGoogle.signInWindows).toBe(1);
});

test("changing a bound source's freshness saves on the binding with no undo step and no report PUT", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const { id } = await boundReport(api, { name: "Freshness", fileId: uniqueFile("1FreshnessE2E", ada), sources: [{ id: "ds1", sheetId: 7 }] });
  await installGoogleBrowser(page, ada);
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
  const freshness = dialog.getByRole("combobox", { name: "Data freshness" });
  await freshness.click();
  await page.getByRole("option", { name: "Daily" }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(freshness).toHaveText(/Daily/);

  await keep.uncheck();
  await expect(freshness).toBeDisabled();
  await keep.check();
  await expect(freshness).toBeEnabled();
  await expect
    .poll(async () => ((await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as { bindings: Record<string, { freshnessSeconds: number | null }> }).bindings.ds1?.freshnessSeconds)
    .toBe(86_400);
  await expect(page.getByRole("button", { name: /^Undo/ })).toBeDisabled();
  expect(reportPuts).toEqual([]);
});
