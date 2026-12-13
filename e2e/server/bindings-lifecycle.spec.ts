import { expect, test } from "@playwright/test";
import { serializeReport } from "../../src/document/serialize";
import type { Report } from "../../src/document/types";
import { csvValues } from "../fakeGoogle";
import { openDataPanel } from "../sampleCsv";
import { apiAs, boundReport, connectGoogle, freshPage, google, installGoogleBrowser, person, signIn } from "../googleServer";

test("Disconnect Google asks first (snapshots stay), runs once with Disconnecting…, and the reports keep their data", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const { id } = await boundReport(api, { name: `Disconnect ${ada.googleSub}`, fileId: "1DisconnectE2E", sources: [{ id: "ds1", sheetId: 7 }] });
  await installGoogleBrowser(page, ada);
  await page.addInitScript(() => {
    window.confirm = () => {
      throw new Error("window.confirm must not be used");
    };
  });
  await signIn(page, ada);
  await page.getByRole("button", { name: `Account: ${ada.email}` }).click();
  await page.getByRole("menu", { name: "Account" }).getByRole("menuitem", { name: "Google connection…" }).click();
  const dialog = page.getByRole("dialog", { name: "Google connection" });
  await expect(dialog.getByTestId("google-connected-account")).toContainText(ada.email);

  await dialog.getByRole("button", { name: "Disconnect Google" }).click();
  const confirm = page.getByRole("dialog", { name: "Disconnect Google" });
  await expect(confirm).toContainText("Existing data snapshots stay");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByTestId("google-connected-account")).toBeVisible();

  await google.hold("revoke", ada);
  await dialog.getByRole("button", { name: "Disconnect Google" }).click();
  await confirm.getByRole("button", { name: "Disconnect Google" }).click();
  const busy = confirm.getByRole("button", { name: "Disconnecting…" });
  await expect(busy).toBeDisabled();
  await busy.click({ force: true });
  await google.started("revoke", ada);
  await google.release("revoke", ada);
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByRole("status")).toContainText("Google disconnected. Existing data snapshots were kept.");
  await expect(dialog.getByRole("button", { name: "Connect Google" })).toBeVisible();

  expect(await (await api.get("/api/google/connection")).json()).toMatchObject({ connected: false });
  const stored = (await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as { bindings: object; report: { dataSources: { snapshot?: { rowCount: number } }[] } };
  expect(stored.bindings).toEqual({});
  expect(stored.report.dataSources[0]!.snapshot).toMatchObject({ rowCount: 2 });
});

test("a copy keeps the last data snapshot and asks to Reconnect; Reconnect binds it and says so in the sidebar", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = "1CopyE2E";
  const { id } = await boundReport(api, { name: `Original ${ada.googleSub}`, fileId: FILE, sources: [{ id: "ds1", sheetId: 7 }] });
  const duplicated = await api.post(`/api/reports/${encodeURIComponent(id)}/duplicate`);
  expect(duplicated.status()).toBe(201);
  const copy = (await duplicated.json()) as { id: string };

  const browserGoogle = await installGoogleBrowser(page, ada);
  await signIn(page, ada, `/r/${encodeURIComponent(copy.id)}`);
  await expect((await openDataPanel(page)).getByText("2 rows").first()).toBeVisible({ timeout: 30_000 });
  const sidebar = page.getByTestId("sidebar-reconnect");
  await expect(sidebar).toContainText("Not connected");

  await page.getByTestId("data-panel").getByRole("button", { name: /^region$/i }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("sheet-reconnect-notice")).toContainText("shows the last data snapshot");
  await expect(dialog.getByRole("button", { name: "Refresh now" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await google.hold("fetch", FILE);
  await openDataPanel(page); // opening the data source closed the Data menu
  await sidebar.getByRole("button", { name: "Reconnect" }).click();
  const running = sidebar.getByRole("button", { name: "Reconnecting…" });
  await expect(running).toBeDisabled();
  await google.started("fetch", FILE);
  await google.release("fetch", FILE);
  await expect(page.getByTestId("sidebar-reconnected")).toHaveText("Reconnected", { timeout: 30_000 });
  await expect(page.getByTestId("sidebar-reconnect")).toHaveCount(0);
  expect(browserGoogle.signInWindows).toBe(0);
  const stored = (await (await api.get(`/api/reports/${encodeURIComponent(copy.id)}`)).json()) as { bindings: Record<string, object> };
  expect(Object.keys(stored.bindings)).toEqual(["ds1"]);
  await page.getByTestId("data-panel").getByRole("button", { name: /^region$/i }).first().click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Refresh now" })).toBeEnabled();
});

test("a co-editor sees the tab picker locked with the connection owner's name, while Refresh now stays enabled", async ({ browser }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const { id } = await boundReport(api, { name: `Shared ${ada.googleSub}`, fileId: "1LockedE2E", sources: [{ id: "ds1", sheetId: 7 }] });
  const grace = person("grace");
  const coeditor = await freshPage(browser);
  await signIn(coeditor.page, grace, `/r/${encodeURIComponent(id)}`);
  const panel = await openDataPanel(coeditor.page);
  await expect(panel.getByText("2 rows").first()).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /^region$/i }).first().click();
  const dialog = coeditor.page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Change tab" })).toBeDisabled();
  await expect(dialog.getByTestId("sheet-rebind-locked")).toContainText(ada.email);
  await expect(dialog.getByRole("radio", { name: /Viewer's/i })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Refresh now" })).toBeEnabled();
  await coeditor.close();
});

test("a source saved before tabs asks to pick its tab (not to Reconnect); picking it binds it", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = "1PreTabsE2E";
  const values = csvValues("region,revenue\nAPAC,10\nEMEA,20");
  const { id: original } = await boundReport(api, { name: `Legacy ${ada.googleSub}`, fileId: FILE, sources: [{ id: "ds1", sheetId: 0, values }] });
  const copy = (await (await api.post(`/api/reports/${encodeURIComponent(original)}/duplicate`)).json()) as { id: string };
  const stored = (await (await api.get(`/api/reports/${encodeURIComponent(copy.id)}`)).json()) as { rev: number; report: Report };
  const legacy = {
    ...stored.report,
    dataSources: stored.report.dataSources.map((ds) => {
      const { gid: _gid, tabName: _tabName, ...sheet } = ds.sheet!;
      return { ...ds, sheet };
    }),
  };
  const saved = await api.put(`/api/reports/${encodeURIComponent(copy.id)}?baseRev=${stored.rev}`, { headers: { "content-type": "application/json" }, data: serializeReport(legacy) });
  expect(saved.ok()).toBe(true);
  const id = copy.id;

  await installGoogleBrowser(page, ada, { files: { [FILE]: { tabs: [{ sheetId: 0, title: "Sheet1", values }] } } });
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);
  await openDataPanel(page);
  const sidebar = page.getByTestId("sidebar-reconnect");
  await expect(sidebar).toContainText("Pick the tab to keep this data up to date");
  await expect(sidebar.getByRole("button", { name: "Reconnect" })).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Pick the tab" }).click();

  const dialog = page.getByRole("dialog");
  const prompt = dialog.getByTestId("sheet-pick-tab");
  await expect(prompt).toContainText("Pick the tab to keep this data up to date.");
  await expect(dialog.getByTestId("sheet-reconnect-notice")).toHaveCount(0);
  await prompt.getByRole("button", { name: "Pick the tab" }).click();
  await expect(dialog.getByRole("radiogroup", { name: "Tab" }).getByRole("radio", { name: "Sheet1" })).toBeVisible();
  await dialog.getByRole("button", { name: "Load tab" }).click();
  await expect(dialog.getByRole("button", { name: "Refresh now" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByTestId("sheet-pick-tab")).toHaveCount(0);
  const after = (await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as { bindings: Record<string, object> };
  expect(Object.keys(after.bindings)).toEqual(["ds1"]);
});
