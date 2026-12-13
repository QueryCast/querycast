import { expect, test, type Page } from "@playwright/test";
import { oneTab, routeSheetsApi } from "../fakeGoogle";

const GOOGLE = { clientId: "123456789012-connecte2e.apps.googleusercontent.com", apiKey: "fake-picker-key" };

type FakeServer = { connected: null | { email: string; status: "active" | "broken" }; connectCalls: { code: string; flow: string }[] };

async function fakeServer(page: Page, initial: FakeServer["connected"], options: { connectDelayMs?: number; refuse?: string } = {}) {
  const state: FakeServer = { connected: initial, connectCalls: [] };
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { server: true, auth: "none", maxSnapshotMb: 500, google: GOOGLE, googleConnect: true } }),
  );
  await page.route("**/api/google/connection", (route) =>
    route.fulfill({
      json: state.connected
        ? { connected: true, shared: true, email: state.connected.email, status: state.connected.status, connectedAt: "2026-11-28T09:00:00.000Z" }
        : { connected: false, shared: true },
    }),
  );
  await page.route("**/api/google/connect", async (route) => {
    const request = route.request();
    state.connectCalls.push(request.postDataJSON());
    expect(request.headers()["x-requested-with"]).toBe("QueryCast");
    if (options.connectDelayMs) await new Promise((resolve) => setTimeout(resolve, options.connectDelayMs));
    if (options.refuse) {
      await route.fulfill({ status: 409, json: { error: options.refuse, code: "no_offline_access" } });
      return;
    }
    state.connected = { email: "ada@example.com", status: "active" };
    await route.fulfill({ json: { accessToken: "ya29.fake", expiresIn: 3599, email: "ada@example.com" } });
  });
  await page.route("https://accounts.google.com/gsi/client", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.google = { accounts: { oauth2: { initCodeClient: (cfg) => ({ requestCode: () => {
        window.__gisScopes = cfg.scope; setTimeout(() => cfg.callback({ code: "4/fake-code" }), 10);
      } }) } } };`,
    }),
  );
  return state;
}

test("an author connects Google once: Connecting… then the connected account, with one request however often they click", async ({ page }) => {
  const server = await fakeServer(page, null, { connectDelayMs: 600 });
  await page.goto("/");
  await page.getByRole("button", { name: "Google connection" }).click();

  const dialog = page.getByRole("dialog", { name: "Google connection" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("everyone who uses it shares this one Google connection");
  const connect = dialog.getByRole("button", { name: "Connect Google" });
  await connect.click();

  const busy = dialog.getByRole("button", { name: "Connecting…" });
  await expect(busy).toBeDisabled();
  await busy.click({ force: true });

  await expect(dialog.getByRole("status")).toHaveText("Connected as ada@example.com.");
  await expect(dialog.getByTestId("google-connected-account")).toContainText("ada@example.com");
  await expect(dialog.getByTestId("google-connected-account")).toContainText("Connected");
  await expect(dialog.getByRole("button", { name: "Connect Google", exact: true })).toHaveCount(0);
  expect(server.connectCalls).toEqual([{ code: "4/fake-code", flow: "popup" }]);
  expect(await page.evaluate(() => (window as unknown as { __gisScopes?: string }).__gisScopes)).toBe("openid https://www.googleapis.com/auth/drive.file");
});

test("a refused connect explains why in place, and Connect can be tried again", async ({ page }) => {
  await fakeServer(page, null, { refuse: "Google didn't give QueryCast offline access." });
  await page.goto("/");
  await page.getByRole("button", { name: "Google connection" }).click();
  const dialog = page.getByRole("dialog", { name: "Google connection" });
  await dialog.getByRole("button", { name: "Connect Google" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Google didn't give QueryCast offline access.");
  await expect(dialog.getByRole("button", { name: "Connect Google" })).toBeEnabled();
});

test("an expired connection shows the account and offers Reconnect", async ({ page }) => {
  await fakeServer(page, { email: "ada@example.com", status: "broken" });
  await page.goto("/");
  await page.getByRole("button", { name: "Google connection" }).click();
  const dialog = page.getByRole("dialog", { name: "Google connection" });
  await expect(dialog.getByTestId("google-connected-account")).toContainText("Google connection expired");
  await dialog.getByRole("button", { name: "Reconnect Google" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Connected as ada@example.com.");
});

test("with the feature off, the library offers no Google connection", async ({ page }) => {
  await page.route("**/api/config", (route) => route.fulfill({ json: { server: true, auth: "none", maxSnapshotMb: 500, google: GOOGLE } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Google connection" })).toHaveCount(0);
});

async function fakeGoogleInPage(page: Page, file: { id: string; name: string }) {
  await page.addInitScript((picked) => {
    const state = { codeRequests: 0, tokenRequests: 0, pickerTokens: [] as string[] };
    const w = window as unknown as Record<string, unknown>;
    w.__qcGoogleTest = state;
    type PickerData = { action: string; docs?: { id: string; name: string }[] };
    class PickerBuilder {
      private cb?: (data: PickerData) => void;
      private token = "";
      addView = () => this;
      setOAuthToken = (token: string) => ((this.token = token), this);
      setDeveloperKey = () => this;
      setAppId = () => this;
      setOrigin = () => this;
      setTitle = () => this;
      setCallback = (cb: (data: PickerData) => void) => ((this.cb = cb), this);
      build = () => ({
        setVisible: () => {
          state.pickerTokens.push(this.token);
          this.cb?.({ action: "picked", docs: [picked] });
        },
      });
    }
    w.google = {
      accounts: {
        oauth2: {
          initCodeClient: (cfg: { callback: (r: { code: string }) => void }) => ({
            requestCode: () => {
              state.codeRequests += 1;
              setTimeout(() => cfg.callback({ code: "4/fake-code" }), 10);
            },
          }),
          initTokenClient: (cfg: { scope: string; callback: (r: { access_token: string; expires_in: number; scope: string }) => void }) => ({
            requestAccessToken: () => {
              state.tokenRequests += 1;
              cfg.callback({ access_token: "tok-own-sign-in", expires_in: 3600, scope: cfg.scope });
            },
          }),
        },
      },
      picker: { Action: { PICKED: "picked", CANCEL: "cancel" }, ViewId: { SPREADSHEETS: "spreadsheets" }, DocsView: class {}, PickerBuilder },
    };
  }, file);
}

const googleInPage = (page: Page) =>
  page.evaluate(() => (window as unknown as { __qcGoogleTest: { codeRequests: number; tokenRequests: number; pickerTokens: string[] } }).__qcGoogleTest);

async function pickPrivateSheet(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByRole("button", { name: "Pick from Google Drive" }).click();
  await expect(page.getByLabel("Data source name")).toHaveValue("Team Sales", { timeout: 30_000 });
}

test("a connected author picks a private sheet with a token from the server: no Google sign-in in the page", async ({ page }) => {
  const server = await fakeServer(page, { email: "ada@example.com", status: "active" });
  let pickerTokenCalls = 0;
  await page.route("**/api/google/picker-token", async (route) => {
    pickerTokenCalls += 1;
    expect(route.request().headers()["x-requested-with"]).toBe("QueryCast");
    await route.fulfill({ json: { accessToken: "ya29.server-minted", expiresIn: 3599 } });
  });
  await fakeGoogleInPage(page, { id: "1TeamSales", name: "Team Sales" });
  const sheets = await routeSheetsApi(page, { "1TeamSales": oneTab("region,revenue\nEMEA,123") });

  await pickPrivateSheet(page);
  expect(pickerTokenCalls).toBe(1);
  expect(await googleInPage(page)).toEqual({ codeRequests: 0, tokenRequests: 0, pickerTokens: ["ya29.server-minted"] });
  expect(new Set(sheets.calls.map((c) => c.auth))).toEqual(new Set(["Bearer ya29.server-minted"]));
  expect(server.connectCalls).toEqual([]);
});

test("an author with no connection yet connects on their first pick, and the Picker uses the token connect returns", async ({ page }) => {
  const server = await fakeServer(page, null);
  await page.route("**/api/google/picker-token", (route) =>
    route.fulfill(
      server.connected
        ? { json: { accessToken: "ya29.server-minted", expiresIn: 3599 } }
        : { status: 409, json: { error: "Connect Google first", code: "not_connected" } },
    ),
  );
  await fakeGoogleInPage(page, { id: "1TeamSales", name: "Team Sales" });
  const sheets = await routeSheetsApi(page, { "1TeamSales": oneTab("region,revenue\nEMEA,123") });

  await pickPrivateSheet(page);
  expect(server.connectCalls).toEqual([{ code: "4/fake-code", flow: "popup" }]);
  expect(await googleInPage(page)).toEqual({ codeRequests: 1, tokenRequests: 0, pickerTokens: ["ya29.fake"] });
  expect(new Set(sheets.calls.map((c) => c.auth))).toEqual(new Set(["Bearer ya29.fake"]));
});
