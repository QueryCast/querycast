import { expect, test, type Page } from "@playwright/test";
import { apiAs, freshPage, google, person, signIn, viewLink } from "../googleServer";
import { clickDataSourceAction, openDataPanel } from "../sampleCsv";

/** Nothing a browser shows of a public sheet comes from Google. */
async function watchGoogle(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(/^https:\/\/[^/]*\.?google(usercontent)?\.com\//, (route) => {
    if (/\/spreadsheets\//.test(route.request().url()) || route.request().url().includes("usercontent")) asked.push(route.request().url());
    return route.abort();
  });
  return asked;
}

async function addSheet(page: Page, fileId: string) {
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByLabel("Google Sheet link").fill(`https://docs.google.com/spreadsheets/d/${fileId}/edit#gid=0`);
  await page.getByRole("button", { name: "Add sheet" }).click();
}

test("a public sheet is read once by the server: the editor and a view link show its copy, and Refresh now updates it", async ({ page, browser }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  const FILE = `1Public${ada.googleSub.replace(/\W/g, "")}`;
  await google.setPublicSheet(FILE, "region,revenue\nAPAC,10\nEMEA,20\n");
  const asked = await watchGoogle(page);
  await signIn(page, ada);
  await addSheet(page, FILE);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Data source name")).toHaveValue("Google Sheet", { timeout: 30_000 });
  await expect(dialog.getByText("2 rows").first()).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Keep data up to date" })).toBeChecked();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  const id = decodeURIComponent(new URL(page.url()).pathname.slice(3));
  await expect.poll(async () => JSON.stringify(await (await api.get(`/api/reports/${encodeURIComponent(id)}`)).json())).toContain(FILE);
  const viewer = await freshPage(browser);
  const viewerAsked = await watchGoogle(viewer.page);
  const bodies: Promise<string>[] = [];
  viewer.page.on("response", (res) => res.url().includes("/api/") && bodies.push(res.text().catch(() => "")));
  await viewer.page.goto(await viewLink(api, id));
  await expect(viewer.page.locator("[data-snapshot-badge]")).toContainText("Data as of");
  expect((await Promise.all(bodies)).join()).not.toContain(FILE);
  await viewer.close();

  const reads = await google.setPublicSheet(FILE, "region,revenue\nAPAC,10\nEMEA,20\nLATAM,30\n");
  expect(reads).toBe(1);
  await google.ageBindings(61, id);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let refreshes = 0;
  await page.route(/\/bindings\/[^/]+\/refresh$/, async (route) => {
    refreshes += 1;
    await held;
    await route.continue();
  });
  const panel = await openDataPanel(page);
  await panel.locator(".group").first().hover();
  await panel.getByRole("button", { name: "Refresh now", exact: true }).dblclick();
  await expect(panel.getByRole("button", { name: /Refreshing/ })).toBeDisabled();
  release();
  await expect(panel.getByText(/Refreshed · 3/)).toBeVisible();
  expect(refreshes).toBe(1);

  await google.setPublicSheet(FILE, null);
  await google.ageBindings(61, id);
  await clickDataSourceAction(page, "Refresh now");
  await expect(page.getByTestId("data-panel").getByText(/Google won't let QueryCast read this sheet/)).toBeVisible();
  expect([...asked, ...viewerAsked]).toEqual([]);
});

test("a sheet that isn't shared says how to share it, and adds nothing", async ({ page }) => {
  const ada = person("ada");
  await signIn(page, ada);
  await addSheet(page, `1Closed${ada.googleSub.replace(/\W/g, "")}`);
  await expect(page.getByText(/Anyone with the link/).last()).toBeVisible();
  await expect(page.getByRole("button", { name: "Google Sheets", exact: true })).toBeVisible();
});
