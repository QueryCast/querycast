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
  mode: { pickerAction: "pick-new" | "grant-file" | "cancel"; sheetId: string; sheetName: string; secondSheet?: { id: string; name: string } },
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
              const second = cfg.secondSheet && state.pickerFileIds.length > 1 && !this.view?.fileIds ? cfg.secondSheet : undefined;
              const id = this.view?.fileIds ?? second?.id ?? cfg.sheetId;
              state.grantedIds.push(id);
              this.cb?.({ action: "picked", docs: [{ id, name: second?.name ?? cfg.sheetName }] });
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

test("server reads Google config from /api/config and Viewer's private sheets load live per viewer without caching on the server", async ({
  browser,
  request,
  baseURL,
}) => {
  const authorContext = await browser.newContext({ baseURL });
  const authorPage = await authorContext.newPage();
  await serveRuntimeGoogleConfig(authorPage);
  await installFakeGoogleClients(authorPage, {
    pickerAction: "pick-new",
    sheetId: "1PrivSrvSheet",
    sheetName: "Live Revenue",
  });
  await routeSheetsApi(authorPage, { "1PrivSrvSheet": oneTab("region,revenue\nEMEA,123") });

  await authorPage.goto("/");
  await authorPage.getByRole("button", { name: "New report" }).click();
  await expect(authorPage).toHaveURL(/\/r\//);
  const reportId = decodeURIComponent(new URL(authorPage.url()).pathname.slice(3));

  await authorPage.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await authorPage.getByRole("button", { name: "Pick from Google Drive" }).click();
  await expect(authorPage.getByLabel("Data source name")).toHaveValue("Live Revenue", { timeout: 30_000 });

  await authorPage.getByRole("radiogroup", { name: "Data credentials" }).getByRole("radio", { name: /Viewer's/ }).click();

  const authorClientIds = await authorPage.evaluate(
    () => (window as unknown as { __qcGoogleTest: { clientIds: string[] } }).__qcGoogleTest.clientIds,
  );
  expect(authorClientIds).toEqual([SERVER_GOOGLE.clientId]);

  await authorPage.getByRole("button", { name: "Close", exact: true }).click();
  await authorPage.getByRole("button", { name: "Add", exact: true }).first().click();
  await authorPage.getByRole("option", { name: /Scorecard/ }).click();
  await expect(authorPage.getByText("123")).toBeVisible({ timeout: 20_000 });

  await expect
    .poll(async () => {
      const stored = await (await request.get(`/api/reports/${encodeURIComponent(reportId)}`)).json();
      return stored.report?.pages?.[0]?.widgets?.length ?? 0;
    })
    .toBe(1);

  await expect.poll(async () => (await (await request.get(`/api/reports/${encodeURIComponent(reportId)}/files`)).json())).toEqual([]);
  await authorContext.close();

  const viewer1Context = await browser.newContext({ baseURL });
  const viewer1 = await viewer1Context.newPage();
  await serveRuntimeGoogleConfig(viewer1);
  await installFakeGoogleClients(viewer1, {
    pickerAction: "grant-file",
    sheetId: "1PrivSrvSheet",
    sheetName: "Live Revenue",
  });
  await routeSheetsApi(viewer1, { "1PrivSrvSheet": oneTab("region,revenue\nAPAC,777") }, async () => {
    const granted = await viewer1.evaluate(
      () => (window as unknown as { __qcGoogleTest: { grantedIds: string[] } }).__qcGoogleTest.grantedIds.includes("1PrivSrvSheet"),
    );
    return granted ? undefined : new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
  });

  await viewer1.goto(`/r/${encodeURIComponent(reportId)}#view`);
  await expect(viewer1.getByRole("button", { name: "Sign in to fetch" })).toBeVisible({ timeout: 30_000 });
  await expect(viewer1.getByText("123")).toHaveCount(0);

  await viewer1.getByRole("button", { name: "Sign in to fetch" }).click();
  await expect(viewer1.getByText("777")).toBeVisible({ timeout: 30_000 });
  await expect(viewer1.getByRole("status")).toHaveCount(0);
  const viewer1Picker = await viewer1.evaluate(
    () => (window as unknown as { __qcGoogleTest: { pickerFileIds: (string | undefined)[] } }).__qcGoogleTest.pickerFileIds,
  );
  expect(viewer1Picker).toEqual(["1PrivSrvSheet"]);
  await viewer1Context.close();

  const viewer2Context = await browser.newContext({ baseURL });
  const viewer2 = await viewer2Context.newPage();
  await serveRuntimeGoogleConfig(viewer2);
  await installFakeGoogleClients(viewer2, {
    pickerAction: "cancel",
    sheetId: "1PrivSrvSheet",
    sheetName: "Live Revenue",
  });
  const viewer2Google = await routeSheetsApi(viewer2, { "1PrivSrvSheet": oneTab("region,revenue\nAPAC,777") });
  viewer2Google.fail = { status: 404 };

  await viewer2.goto(`/r/${encodeURIComponent(reportId)}#view`);
  await expect(viewer2.getByRole("button", { name: "Sign in to fetch" })).toBeVisible({ timeout: 30_000 });
  await viewer2.getByRole("button", { name: "Sign in to fetch" }).click();
  await expect(viewer2.getByRole("status").filter({ hasText: "You don't have access to this sheet" })).toBeVisible({
    timeout: 30_000,
  });
  await viewer2Context.close();
});

test("owner snapshot and viewer live sheet coexist across accounts and owner refresh", async ({ browser, request, baseURL }) => {
  const authorContext = await browser.newContext({ baseURL });
  const author = await authorContext.newPage();
  await serveRuntimeGoogleConfig(author);
  await installFakeGoogleClients(author, {
    pickerAction: "pick-new", sheetId: "1Owner", sheetName: "Owner Revenue",
    secondSheet: { id: "1Viewer", name: "Viewer Revenue" },
  });
  const authorGoogle = await routeSheetsApi(author, { "1Owner": oneTab("region,revenue\nEMEA,123"), "1Viewer": oneTab("region,revenue\nEMEA,456") });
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
  await (await openDataPanel(author)).getByRole("button", { name: "Add data" }).click();
  await author.getByRole("dialog", { name: "Add data" }).getByRole("button", { name: "Google Sheets", exact: true }).click();
  await author.getByRole("button", { name: "Pick from Google Drive" }).click();
  await expect(author.getByLabel("Data source name")).toHaveValue("Viewer Revenue", { timeout: 30_000 });
  await author.getByRole("radiogroup", { name: "Data credentials" }).getByRole("radio", { name: /Viewer's/ }).click();
  await author.getByRole("button", { name: "Close", exact: true }).click();
  await expect.poll(async () => (await (await request.get(`/api/reports/${reportId}`)).json()).report.dataSources[1]?.sheet?.dataCredentials).toBe("viewer");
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
  await installFakeGoogleClients(viewer, { pickerAction: "grant-file", sheetId: "1Viewer", sheetName: "Viewer Revenue" });
  await routeSheetsApi(viewer, { "1Viewer": oneTab("region,revenue\nAPAC,777") }, async () => {
    const granted = await viewer.evaluate(() => (window as unknown as { __qcGoogleTest: { grantedIds: string[] } }).__qcGoogleTest.grantedIds.includes("1Viewer"));
    return granted ? undefined : new Response('{"error":{"code":404}}', { status: 404 });
  });
  await viewer.goto(`/r/${reportId}`);
  const snapshotBadge = viewer.locator("[data-snapshot-badge]").filter({ hasText: "Owner Revenue" });
  await expect(snapshotBadge).toContainText(/Data as of/, { timeout: 30_000 });
  await expect(snapshotBadge.locator("time")).toHaveAttribute("title", /.+/);
  await expect(viewer.getByRole("button", { name: "Sign in to fetch" }).first()).toBeVisible({ timeout: 30_000 });
  await viewer.getByRole("button", { name: "Sign in to fetch" }).first().click();
  await expect(viewer.getByRole("button", { name: /Sign in to fetch|Fetching/ })).toHaveCount(0, { timeout: 30_000 });
  expect(await viewer.evaluate(() => (window as unknown as { __qcGoogleTest: { pickerFileIds: (string | undefined)[] } }).__qcGoogleTest.pickerFileIds)).toEqual(["1Viewer"]);
  for (const [name, value] of [["Owner Revenue", "999"], ["Viewer Revenue", "777"]] as const) {
    const row = (await openDataPanel(viewer)).locator("div.group").filter({ has: viewer.getByRole("button", { name, exact: true }) });
    await row.hover();
    await row.getByRole("button", { name: "Edit fields" }).click();
    await expect(viewer.getByText(value, { exact: true })).toBeVisible({ timeout: 30_000 });
    await viewer.getByRole("button", { name: "Close", exact: true }).click();
  }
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
