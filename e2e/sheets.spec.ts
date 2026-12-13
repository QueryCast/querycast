import { expect, test, type Page } from "@playwright/test";
import { oneTab, routeSheetsApi } from "./fakeGoogle";
import { clickDataSourceAction, openDataPanel } from "./sampleCsv";

type Handle = { __qc: { doc: { getState: () => { canUndo: boolean; history: { past: unknown[] }; report: { dataSources: { kind: string; rowCount?: number; sheet?: unknown; fields: { id: string; sourceName: string }[] }[] } } } } };
const undoDepth = (page: Page) => page.evaluate(() => (window as unknown as Handle).__qc.doc.getState().history.past.length);
const sources = (page: Page) => page.evaluate(() => (window as unknown as Handle).__qc.doc.getState().report.dataSources);

async function readSavedReportJson(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((db) => db.name === "querycast")) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("reports")) return null;
      const records = await new Promise<Array<{ updatedAt: string; json: string }>>((resolve, reject) => {
        const req = db.transaction("reports", "readonly").objectStore("reports").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return records[0]?.json ?? null;
    } finally {
      db.close();
    }
  });
}

const SHEET_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQtestpublishedid/pubhtml";

async function serveSheet(page: Page, reply: { csv: string | null }) {
  await page.route(/docs\.google\.com\/spreadsheets\//, (route) => {
    if (reply.csv === null) return route.abort("failed");
    return route.fulfill({ status: 200, contentType: "text/csv; charset=utf-8", headers: { "access-control-allow-origin": "*" }, body: reply.csv });
  });
}

test("a published Google Sheet loads like a CSV, refreshes keeping field ids, and opens from its cached copy", async ({ page }) => {
  const reply: { csv: string | null } = { csv: "region,revenue\nAPAC,10\nEMEA,20\nAmericas,30\n" };
  await serveSheet(page, reply);
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();

  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByLabel("Google Sheet link").fill(SHEET_URL);
  await page.getByRole("button", { name: "Add sheet" }).click();
  await expect(page.getByLabel("Data source name")).toHaveValue("Google Sheet", { timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();

  const [loaded] = await sources(page);
  expect(loaded).toMatchObject({ kind: "sheets", sheet: { id: "2PACX-1vQtestpublishedid", published: true } });
  expect(loaded!.fields.map((f) => f.sourceName)).toEqual(["region", "revenue"]);
  expect(loaded!.rowCount).toBe(3);
  await expect((await openDataPanel(page)).getByText("revenue")).toBeVisible();

  const depth = await undoDepth(page);
  reply.csv = "region,sales\nAPAC,10\nEMEA,20\nAmericas,30\nLATAM,40\n";
  await clickDataSourceAction(page, "Refresh sheet");
  await expect(page.getByRole("status").filter({ hasText: /columns differ/i })).toBeVisible();
  expect((await sources(page))[0]!.fields).toEqual(loaded!.fields);
  expect((await sources(page))[0]!.rowCount).toBe(4);
  expect(await undoDepth(page)).toBe(depth);

  reply.csv = null;
  await expect.poll(async () => (await readSavedReportJson(page))?.includes('"rowCount": 4') ?? false).toBe(true);
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: /showing the last copy/i })).toBeVisible({ timeout: 30_000 });
  await clickDataSourceAction(page, "Edit fields");
  await expect(page.getByRole("dialog").getByText("LATAM")).toBeVisible();
});

test("a link that is not a Google Sheet is explained in the dialog", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByLabel("Google Sheet link").fill("https://example.com/data.csv");
  await page.getByRole("button", { name: "Add sheet" }).click();
  await expect(page.getByRole("alert")).toContainText("not a Google Sheets link");
});

test("hides the private sheets option when Google credentials are not set", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await expect(page.getByLabel("Google Sheet link")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pick from Google Drive" })).toHaveCount(0);
  await expect(page.getByText("Private Google Sheet")).toHaveCount(0);
});

test("a private Google Sheet loads via GIS + Picker, opens from cache after reload, and asks for sign-in to refresh", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = {
      authCalls: 0,
      scopes: [] as string[],
      pickerTokens: [] as string[],
    };
    (window as unknown as Record<string, unknown>).__qcGoogleTest = state;
    (window as unknown as Record<string, unknown>).__qcGoogleConfig = {
      clientId: "123456789012-e2etest.apps.googleusercontent.com",
      apiKey: "fake-e2e-picker-key",
      appId: "123456789012",
    };

    class FakeDocsView {
      readonly viewId?: string;
      constructor(viewId?: string) {
        this.viewId = viewId;
      }
    }

    class FakePickerBuilder {
      private cb?: (data: { action: string; docs?: { id: string; name: string }[] }) => void;
      addView() {
        return this;
      }
      setOAuthToken(token: string) {
        state.pickerTokens.push(token);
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
            this.cb?.({ action: "picked", docs: [{ id: "1PrivSheetE2E", name: "Private Q4" }] });
          },
        };
      }
    }

    (window as unknown as Record<string, unknown>).google = {
      accounts: {
        oauth2: {
          initTokenClient(cfg: { scope: string; callback: (r: { access_token: string; expires_in: number; scope: string }) => void }) {
            return {
              requestAccessToken() {
                state.authCalls += 1;
                state.scopes.push(cfg.scope);
                cfg.callback({
                  access_token: `tok-e2e-${state.authCalls}`,
                  expires_in: 3600,
                  scope: cfg.scope,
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
  });

  const google = await routeSheetsApi(page, { "1PrivSheetE2E": oneTab("region,revenue\nAPAC,10\nEMEA,20") });
  const reads = () => google.calls.filter((c) => c.method === "POST").map((c) => c.auth);

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByRole("button", { name: "Pick from Google Drive" }).click();

  await expect(page.getByLabel("Data source name")).toHaveValue("Private Q4", { timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();

  const [loaded] = await sources(page);
  expect(loaded).toMatchObject({
    kind: "sheets",
    name: "Private Q4",
    sheet: { id: "1PrivSheetE2E", published: false, private: true },
  });
  expect(reads()).toEqual(["Bearer tok-e2e-1"]);

  const serialized = await page.evaluate(() => (window as unknown as { __qc: { serialize: () => string } }).__qc.serialize());
  expect(serialized).not.toContain("tok-e2e");
  expect(serialized).not.toContain("fake-e2e-picker-key");

  const testStateBeforeReload = await page.evaluate(
    () => (window as unknown as { __qcGoogleTest: { authCalls: number; scopes: string[] } }).__qcGoogleTest,
  );
  expect(testStateBeforeReload.authCalls).toBe(1);
  expect(testStateBeforeReload.scopes).toEqual(["https://www.googleapis.com/auth/drive.file"]);

  await expect.poll(async () => (await readSavedReportJson(page))?.includes('"Private Q4"') ?? false).toBe(true);
  await page.reload();

  await expect(page.getByRole("status").filter({ hasText: /Sign in with Google to refresh/i })).toBeVisible({
    timeout: 30_000,
  });
  const authAfterReload = await page.evaluate(
    () => (window as unknown as { __qcGoogleTest: { authCalls: number } }).__qcGoogleTest.authCalls,
  );
  expect(authAfterReload).toBe(0);

  await clickDataSourceAction(page, "Edit fields");
  await expect(page.getByRole("dialog").getByText("EMEA")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  google.files["1PrivSheetE2E"] = oneTab("region,sales\nAPAC,10\nEMEA,20\nLATAM,40");
  await page.getByRole("button", { name: "Sign in to refresh" }).click();
  await expect(page.getByRole("status").filter({ hasText: /columns differ/i })).toBeVisible({ timeout: 30_000 });
  expect((await sources(page))[0]!.fields).toEqual(loaded!.fields);
  expect(reads()).toEqual(["Bearer tok-e2e-1", "Bearer tok-e2e-1"]);

  await clickDataSourceAction(page, "Edit fields");
  await expect(page.getByRole("dialog").getByText("LATAM")).toBeVisible();
});

test("viewer's data credentials: grants access via single-file Picker to load live, or shows no-access message", async ({
  browser,
  baseURL,
}) => {
  async function installFakeGoogle(
    page: Page,
    mode: { pickerAction: "pick-new" | "grant-file" | "cancel"; sheetId: string; sheetName: string },
  ) {
    await page.addInitScript((cfg) => {
      const state = {
        authCalls: 0,
        pickerFileIds: [] as (string | undefined)[],
        grantedIds: [] as string[],
      };
      (window as unknown as Record<string, unknown>).__qcGoogleTest = state;
      (window as unknown as Record<string, unknown>).__qcGoogleConfig = {
        clientId: "123456789012-e2etest.apps.googleusercontent.com",
        apiKey: "fake-e2e-picker-key",
        appId: "123456789012",
      };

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
              scope: string;
              callback: (r: { access_token: string; expires_in: number; scope: string }) => void;
            }) {
              return {
                requestAccessToken() {
                  state.authCalls += 1;
                  tokenCfg.callback({
                    access_token: `tok-viewer-${state.authCalls}`,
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

  const authorContext = await browser.newContext({ baseURL });
  const authorPage = await authorContext.newPage();
  await installFakeGoogle(authorPage, { pickerAction: "pick-new", sheetId: "1PrivViewerE2E", sheetName: "Team Pipeline" });
  await routeSheetsApi(authorPage, { "1PrivViewerE2E": oneTab("region,revenue\nEMEA,100") });

  await authorPage.goto("/");
  await authorPage.getByRole("button", { name: "New report" }).click();
  await authorPage.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await authorPage.getByRole("button", { name: "Pick from Google Drive" }).click();
  await expect(authorPage.getByLabel("Data source name")).toHaveValue("Team Pipeline", { timeout: 30_000 });

  const credentialsGroup = authorPage.getByRole("radiogroup", { name: "Data credentials" });
  await expect(credentialsGroup).toBeVisible();
  const ownerOption = credentialsGroup.getByRole("radio", { name: /Owner's/ });
  const viewerOption = credentialsGroup.getByRole("radio", { name: /Viewer's/ });
  await expect(ownerOption).toBeVisible();
  await expect(viewerOption).toBeVisible();
  await viewerOption.click();
  await ownerOption.click();
  expect((await sources(authorPage))[0]!.sheet).toMatchObject({ private: true, dataCredentials: "owner" });
  await viewerOption.click();
  expect((await sources(authorPage))[0]!.sheet).toMatchObject({ private: true, dataCredentials: "viewer" });
  await authorPage.getByRole("button", { name: "Close", exact: true }).click();

  await authorPage.getByRole("button", { name: "Add", exact: true }).first().click();
  await authorPage.getByRole("option", { name: /Scorecard/ }).click();
  await expect(authorPage.getByText("100")).toBeVisible({ timeout: 20_000 });
  const exportedJson = await authorPage.evaluate(
    () => (window as unknown as { __qc: { serialize: () => string } }).__qc.serialize(),
  );
  await authorContext.close();

  const reportUpload = {
    name: "team-pipeline.querycast.json",
    mimeType: "application/json",
    buffer: Buffer.from(exportedJson),
  };

  const viewerWithAccess = await browser.newContext({ baseURL });
  const page1 = await viewerWithAccess.newPage();
  await installFakeGoogle(page1, { pickerAction: "grant-file", sheetId: "1PrivViewerE2E", sheetName: "Team Pipeline" });
  let driveAttempts = 0; // tab-list requests: one refused before the grant, one after
  await routeSheetsApi(page1, { "1PrivViewerE2E": oneTab("region,revenue\nEMEA,250") }, async ({ method }) => {
    if (method === "GET") driveAttempts += 1;
    const granted = await page1.evaluate(
      () => (window as unknown as { __qcGoogleTest: { grantedIds: string[] } }).__qcGoogleTest.grantedIds.includes("1PrivViewerE2E"),
    );
    return granted ? undefined : new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
  });

  await page1.goto("/");
  await page1.getByRole("button", { name: "New report" }).click();
  await page1.locator("header input[type=file]").setInputFiles(reportUpload);
  await expect(page1.getByRole("button", { name: "Sign in to fetch" }).first()).toBeVisible({ timeout: 30_000 });

  await page1.getByRole("button", { name: "Sign in to fetch" }).first().click();
  await expect(page1.getByText("250")).toBeVisible({ timeout: 30_000 });
  await expect(page1.getByRole("status")).toHaveCount(0);
  const viewer1State = await page1.evaluate(
    () => (window as unknown as { __qcGoogleTest: { pickerFileIds: (string | undefined)[] } }).__qcGoogleTest,
  );
  expect(viewer1State.pickerFileIds).toEqual(["1PrivViewerE2E"]);
  expect(driveAttempts).toBe(2);
  await viewerWithAccess.close();

  const viewerNoAccess = await browser.newContext({ baseURL });
  const page2 = await viewerNoAccess.newPage();
  await installFakeGoogle(page2, { pickerAction: "cancel", sheetId: "1PrivViewerE2E", sheetName: "Team Pipeline" });
  const viewer2Google = await routeSheetsApi(page2, { "1PrivViewerE2E": oneTab("region,revenue\nEMEA,250") });
  viewer2Google.fail = { status: 404 };

  await page2.goto("/");
  await page2.getByRole("button", { name: "New report" }).click();
  await page2.locator("header input[type=file]").setInputFiles(reportUpload);
  await expect(page2.getByRole("button", { name: "Sign in to fetch" }).first()).toBeVisible({ timeout: 30_000 });

  await page2.getByRole("button", { name: "Sign in to fetch" }).first().click();
  await expect(page2.getByRole("status").filter({ hasText: "You don't have access to this sheet" })).toBeVisible({
    timeout: 30_000,
  });
  const viewer2State = await page2.evaluate(
    () => (window as unknown as { __qcGoogleTest: { pickerFileIds: (string | undefined)[] } }).__qcGoogleTest,
  );
  expect(viewer2State.pickerFileIds).toEqual(["1PrivViewerE2E"]);
  await viewerNoAccess.close();
});
