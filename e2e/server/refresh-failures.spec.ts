import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiAs, boundReport, connectGoogle, freshPage, google, installGoogleBrowser, person, refreshNow, signIn, viewLink } from "../googleServer";
import { expectInDataPanel, openDataPanel } from "../sampleCsv";

async function expiredConnection(fileId: string) {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const { id } = await boundReport(api, { name: "Expired", fileId, sources: [{ id: "ds1", sheetId: 7 }] });
  await google.expire(ada);
  const refreshed = await refreshNow(api, id, "ds1");
  expect(refreshed).toMatchObject({ status: 409, body: { reason: "invalid_grant" } });
  return { ada, api, id };
}

test("the connection's owner sees the banner, opens the data source from it, and Reconnects (once, with Reconnecting…)", async ({ page }) => {
  const FILE = `1ExpiredOwnerE2E${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const { ada, id } = await expiredConnection(FILE);
  const browserGoogle = await installGoogleBrowser(page, ada);
  await signIn(page, ada, `/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(page, "2 rows");
  const banner = page.getByTestId("refresh-failure-banner");
  await expect(banner).toContainText("1 data source can't refresh. Data as of");
  await expect(page.locator("[data-data-menu]")).toContainText("A data source needs attention");
  await openDataPanel(page);
  await expect(page.getByTestId("sidebar-refresh-failure")).toHaveCount(1);
  await page.keyboard.press("Escape");

  await banner.getByRole("button", { name: /^Open / }).click();
  const dialog = page.getByRole("dialog");
  const failure = dialog.getByTestId("refresh-failure");
  await expect(failure).toContainText("Google connection expired");
  await expect(failure).not.toContainText("Ask");
  await expect(banner).toHaveCount(0);

  await google.hold("fetch", FILE);
  await failure.getByRole("button", { name: "Reconnect" }).click();
  const running = dialog.getByRole("button", { name: "Reconnecting…" });
  await expect(running).toBeDisabled();
  await running.click({ force: true });
  await google.started("fetch", FILE);
  await google.release("fetch", FILE);
  await expect(dialog.getByRole("status").filter({ hasText: "Reconnected" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByTestId("refresh-failure")).toHaveCount(0);
  await expect(dialog.getByTestId("freshness-status")).toContainText("Last refreshed");
  expect(browserGoogle.signInWindows).toBe(1);

  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("refresh-failure-banner")).toHaveCount(0);
  await expect(page.locator("[data-data-menu]")).not.toContainText("needs attention");
  await openDataPanel(page);
  await expect(page.getByTestId("sidebar-refresh-failure")).toHaveCount(0);
});

test("the banner can be dismissed, and a co-editor is told whom to ask to reconnect", async ({ browser }) => {
  const { ada, id } = await expiredConnection("1ExpiredCoEditorE2E");
  const grace = person("grace");
  const coeditor = await freshPage(browser);
  await signIn(coeditor.page, grace, `/r/${encodeURIComponent(id)}`);
  await expectInDataPanel(coeditor.page, "2 rows");
  const banner = coeditor.page.getByTestId("refresh-failure-banner");
  await expect(banner).toContainText("1 data source can't refresh.");
  await banner.getByRole("button", { name: "Dismiss notice" }).click();
  await expect(banner).toHaveCount(0);

  await (await openDataPanel(coeditor.page)).getByRole("button", { name: /^region$/i }).first().click();
  const dialog = coeditor.page.getByRole("dialog");
  await expect(dialog.getByTestId("refresh-failure")).toContainText(`Google connection expired · Ask ${ada.email} to reconnect`);
  await expect(dialog.getByRole("button", { name: "Reconnect" })).toHaveCount(0);
  await coeditor.close();
});

test("a view link only ever sees 'Data as of', never a failure", async ({ browser }) => {
  const { api, id } = await expiredConnection("1ExpiredViewE2E");
  const link = await viewLink(api, id);
  const viewer = await freshPage(browser);
  await viewer.page.goto(link);
  const badge = viewer.page.locator("[data-snapshot-badge]");
  await expect(badge).toContainText("Data as of", { timeout: 30_000 });
  await expect(viewer.page.getByTestId("refresh-failure-banner")).toHaveCount(0);
  await expect(viewer.page.getByTestId("sidebar-refresh-failure")).toHaveCount(0);
  await expect(viewer.page.getByText(/can't refresh|connection expired|reconnect/i)).toHaveCount(0);
  const share = (await (await viewer.page.request.get("/api/share", { headers: { "x-querycast-share-token": link.slice(3) } })).json()) as { bindings: Record<string, object> };
  expect(Object.keys(share.bindings.ds1!)).not.toContain("failure");
  await viewer.close();
});
