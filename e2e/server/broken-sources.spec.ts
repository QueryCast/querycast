import { expect, test, type Page } from "@playwright/test";
import { apiAs, boundReport, connectGoogle, google, installGoogleBrowser, person, refreshNow, signIn, type Person } from "../googleServer";

async function openGoogleConnection(page: Page, who: Person) {
  await page.getByRole("button", { name: `Account: ${who.email}` }).click();
  await page.getByRole("menu", { name: "Account" }).getByRole("menuitem", { name: "Google connection…" }).click();
  return page.getByRole("dialog", { name: "Google connection" });
}

test("the library dots reports with broken data sources; Google connection lists them and opens each one", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  const FILE = "1BrokenLibraryE2E";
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

  await installGoogleBrowser(page, ada);
  await signIn(page, ada);
  const row = page.locator("li").filter({ has: page.locator(`a[href="/r/${encodeURIComponent(id)}"]`) });
  const dot = row.getByTestId("library-broken-dot");
  await expect(dot).toBeVisible();
  await expect(dot).toHaveAttribute("title", "1 data source on your Google connection can't refresh. See Google connection.");
  await expect(page.getByTestId("library-broken-dot")).toHaveCount(1);

  const dialog = await openGoogleConnection(page, ada);
  const list = dialog.getByTestId("google-broken-sources");
  await expect(list).toContainText("1 data source isn't refreshing");
  const items = list.getByRole("link");
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(`${report.name} · Targets`);
  await expect(items.first()).toContainText("Can't read this tab any more");

  await items.first().click();
  await expect(page).toHaveURL(new RegExp(`/r/${id}$`));
  const editor = page.getByRole("dialog");
  await expect(editor.getByRole("textbox", { name: "Data source name" })).toHaveValue("Targets");
  await expect(editor.getByTestId("refresh-failure")).toContainText("Can't read this tab any more");
  await expect(editor.getByRole("button", { name: "Pick it again" })).toBeVisible();
});

test("signing in a different account asks Replace Google account (breaks N data sources): Cancel keeps it, confirm replaces once", async ({ page }) => {
  const ada = person("ada");
  const api = await apiAs(ada);
  await connectGoogle(api, ada);
  await boundReport(api, {
    name: `Replace ${ada.googleSub}`,
    fileId: "1ReplaceE2E",
    sources: [
      { id: "ds1", name: "Orders", sheetId: 7 },
      { id: "ds2", name: "Targets", sheetId: 8 },
    ],
  });
  const work = { email: `work-${ada.email}`, googleSub: `${ada.googleSub}-work` };
  const browserGoogle = await installGoogleBrowser(page, ada);
  await signIn(page, ada);
  const dialog = await openGoogleConnection(page, ada);
  await expect(dialog.getByTestId("google-connected-account")).toContainText(ada.email);

  browserGoogle.account = work;
  await dialog.getByRole("button", { name: "Use another account" }).click();
  const confirm = page.getByRole("dialog", { name: "Replace Google account?" });
  await expect(confirm.getByTestId("replace-google-account")).toContainText(`You signed in as ${work.email}, not ${ada.email}`);
  await expect(confirm.getByTestId("replace-google-account")).toContainText("stops the 2 data sources it keeps up to date");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByTestId("google-connected-account")).toContainText(ada.email);
  expect(((await (await api.get("/api/google/connection")).json()) as { email: string }).email).toBe(ada.email);

  await dialog.getByRole("button", { name: "Use another account" }).click();
  await google.hold("revoke", ada);
  await confirm.getByRole("button", { name: "Replace Google account (breaks 2 data sources)" }).click();
  const running = confirm.getByRole("button", { name: "Replacing…" });
  await expect(running).toBeDisabled();
  await running.click({ force: true });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await google.started("revoke", ada);
  await google.release("revoke", ada);
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText(`Connected as ${work.email}. 2 data sources need their sheets picked again.`);
  await expect(dialog.getByTestId("google-connected-account")).toContainText(work.email);
  await expect(dialog.getByTestId("google-broken-sources").getByRole("link")).toHaveCount(2);
  await expect(dialog.getByTestId("google-broken-sources")).toContainText("The Google account that picked this sheet was replaced");
});
