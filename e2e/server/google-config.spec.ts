import { expect, test, type Page } from "@playwright/test";
import { oneTab, routeSheetsApi } from "../fakeGoogle";
import { openDataPanel } from "../sampleCsv";

const SERVER_GOOGLE = {
  clientId: "123456789012-servere2e.apps.googleusercontent.com",
  apiKey: "fake-server-picker-key",
};

async function serveRuntimeGoogleConfig(page: Page) {
  await page.route("**/api/config", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ server: true, auth: "none", google: SERVER_GOOGLE }),
    }),
  );
}

async function installFakeGoogleClients(
  page: Page,
  mode: { pickerAction: "pick-new" | "grant-file" | "cancel"; sheetId: string; sheetName: string },
) {
  await page.addInitScript((cfg) => {
    const state = {
      authCalls: 0,
      clientIds: [] as string[],
      pickerFileIds: [] as (string | undefined)[],
      grantedIds: [] as string[],
    };
    (window as unknown as Record<string, unknown>).__qcGoogleTest = state;

    class FakeDocsView {
      readonly viewId?: string;
      fileIds?: string;
      constructor(viewId?: string) {
        this.viewId = viewId;
      }
      setFileIds(ids: string) {
        this.fileIds = ids;
        return this;
      }
    }

    class FakePickerBuilder {
      private cb?: (data: { action: string; docs?: { id: string; name: string }[] }) => void;
      private view?: FakeDocsView;
      addView(view: FakeDocsView) {
        this.view = view;
        return this;
      }
      setOAuthToken() {
        return this;
      }
      setDeveloperKey() {
        return this;
      }
      setAppId() {
        return this;
      }
      setOrigin() {
        return this;
      }
      setTitle() {
        return this;
      }
      setCallback(cb: (data: { action: string; docs?: { id: string; name: string }[] }) => void) {
        this.cb = cb;
        return this;
      }
      build() {
        return {
          setVisible: () => {
            state.pickerFileIds.push(this.view?.fileIds);
            if (cfg.pickerAction === "cancel") {
              this.cb?.({ action: "cancel" });
            } else {
              const id = this.view?.fileIds ?? cfg.sheetId;
              state.grantedIds.push(id);
              this.cb?.({ action: "picked", docs: [{ id, name: cfg.sheetName }] });
            }
          },
        };
      }
    }

    (window as unknown as Record<string, unknown>).google = {
      accounts: {
        oauth2: {
          initTokenClient(tokenCfg: {
            client_id: string;
            scope: string;
            callback: (r: { access_token: string; expires_in: number; scope: string }) => void;
          }) {
            return {
              requestAccessToken() {
                state.authCalls += 1;
                state.clientIds.push(tokenCfg.client_id);
                tokenCfg.callback({
                  access_token: `tok-srv-${state.authCalls}`,
                  expires_in: 3600,
                  scope: tokenCfg.scope,
                });
              },
            };
          },
        },
      },
      picker: {
        Action: { PICKED: "picked", CANCEL: "cancel" },
        ViewId: { SPREADSHEETS: "spreadsheets" },
        DocsView: FakeDocsView,
        PickerBuilder: FakePickerBuilder,
      },
    };
  }, mode);
}

test("another person sees the owner's refreshed copy of a private sheet without signing in", async ({ browser, request, baseURL }) => {
  const authorContext = await browser.newContext({ baseURL });
  const author = await authorContext.newPage();
  await serveRuntimeGoogleConfig(author);
  await installFakeGoogleClients(author, {
    pickerAction: "pick-new", sheetId: "1Owner", sheetName: "Owner Revenue",
  });
  const authorGoogle = await routeSheetsApi(author, { "1Owner": oneTab("region,revenue\nEMEA,123") });
  await author.goto("/");
  await author.getByRole("button", { name: "New report" }).click();
  await expect(author).toHaveURL(/\/r\//);
  const reportId = decodeURIComponent(new URL(author.url()).pathname.slice(3));
  await author.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await author.getByRole("button", { name: "Pick from Google Drive" }).click();
  await expect(author.getByLabel("Data source name")).toHaveValue("Owner Revenue", { timeout: 30_000 });
  await author.getByRole("button", { name: "Close", exact: true }).click();
  await expect.poll(async () => (await (await request.get(`/api/reports/${reportId}`)).json()).report.dataSources[0]?.snapshot?.hash, { timeout: 30_000 }).toBeTruthy();
  const initial = (await (await request.get(`/api/reports/${reportId}`)).json()).report.dataSources[0].snapshot.hash;
  authorGoogle.files["1Owner"] = oneTab("region,revenue\nEMEA,999");
  const authorPanel = await openDataPanel(author);
  await authorPanel.getByRole("button", { name: "Owner Revenue", exact: true }).hover();
  await authorPanel.locator("div.group").filter({ has: author.getByRole("button", { name: "Owner Revenue", exact: true }) }).getByRole("button", { name: "Refresh sheet" }).click();
  await expect.poll(async () => (await (await request.get(`/api/reports/${reportId}`)).json()).report.dataSources[0]?.snapshot?.hash, { timeout: 30_000 }).not.toBe(initial);
  const storedText = await (await request.get(`/api/reports/${reportId}`)).text();
  expect(storedText).not.toContain("tok-srv-");
  await authorContext.close();

  const viewerContext = await browser.newContext({ baseURL });
  const viewer = await viewerContext.newPage();
  await serveRuntimeGoogleConfig(viewer);
  await viewer.goto(`/r/${reportId}`);
  const snapshotBadge = viewer.locator("[data-snapshot-badge]").filter({ hasText: "Owner Revenue" });
  await expect(snapshotBadge).toContainText(/Data as of/, { timeout: 30_000 });
  await expect(snapshotBadge.locator("time")).toHaveAttribute("title", /.+/);
  await expect(viewer.getByRole("button", { name: "Sign in to fetch" })).toHaveCount(0);
  const row = (await openDataPanel(viewer)).locator("div.group").filter({ has: viewer.getByRole("button", { name: "Owner Revenue", exact: true }) });
  await row.hover();
  await row.getByRole("button", { name: "Edit fields" }).click();
  await expect(viewer.getByText("999", { exact: true })).toBeVisible({ timeout: 30_000 });
  await viewerContext.close();
});

test("googleConnect works without a Picker API key while keeping Sheets Picker hidden", async ({ page }) => {
  await page.route("**/api/config", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        server: true,
        auth: "none",
        maxSnapshotMb: 500,
        google: { clientId: SERVER_GOOGLE.clientId },
        googleConnect: true,
      }),
    }),
  );
  await page.route("**/api/google/connection", (route) =>
    route.fulfill({ json: { connected: false, shared: true } }),
  );

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Google connection" })).toBeVisible();

  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await expect(page.getByLabel("Google Sheet link")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pick from Google Drive" })).toHaveCount(0);
});
