import type { Page } from "@playwright/test";
import { createFakeSheetsApi, type FakeFile, type FakeSheetsApi } from "../src/test/fakeSheetsApi";

export type { FakeSheetsApi };

export const csvValues = (csv: string): string[][] =>
  csv
    .trim()
    .split("\n")
    .map((line) => line.split(","));

export const oneTab = (csv: string, title = "Sheet1", sheetId = 0): FakeFile => ({ tabs: [{ sheetId, title, values: csvValues(csv) }] });

export async function routeSheetsApi(
  page: Page,
  files: Record<string, FakeFile>,
  before?: (call: { url: URL; method: string }) => Promise<Response | undefined> | Response | undefined,
): Promise<FakeSheetsApi> {
  const api = createFakeSheetsApi(files);
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
  await page.route(/^https:\/\/sheets\.googleapis\.com\//, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = new URL(request.url());
    const early = await before?.({ url, method: request.method() });
    const res =
      early ??
      (await api
        .fetch(url.href, { method: request.method(), headers: request.headers(), body: request.postData() ?? undefined })
        .catch(() => null));
    if (!res) return route.abort("failed");
    return route.fulfill({ status: res.status, contentType: "application/json", headers: cors, body: await res.text() });
  });
  return api;
}

/** As on a server with a Google client and a Picker key, but no Google connection of its own. */
export const offerPrivateSheets = (page: Page) =>
  page.route("**/api/config", async (route) => {
    const response = await route.fetch();
    const google = { clientId: "123456789012-e2etest.apps.googleusercontent.com", apiKey: "fake-e2e-picker-key" };
    await route.fulfill({ response, json: { ...(await response.json()), google } });
  });

export async function installFakeGoogleClient(page: Page, file: { id: string; name: string }): Promise<void> {
  await offerPrivateSheets(page);
  await page.addInitScript((picked) => {
    const state = { authCalls: 0, pickerFileIds: [] as (string | undefined)[] };
    const w = window as unknown as Record<string, unknown>;
    w.__qcGoogleTest = state;
    type PickerData = { action: string; docs?: { id: string; name: string }[] };
    class FakeDocsView {
      fileIds?: string;
      setFileIds(ids: string) {
        this.fileIds = ids;
        return this;
      }
    }
    class FakePickerBuilder {
      private cb?: (data: PickerData) => void;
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
      setCallback(cb: (data: PickerData) => void) {
        this.cb = cb;
        return this;
      }
      build() {
        return {
          setVisible: () => {
            state.pickerFileIds.push(this.view?.fileIds);
            this.cb?.({ action: "picked", docs: [{ id: this.view?.fileIds ?? picked.id, name: picked.name }] });
          },
        };
      }
    }
    w.google = {
      accounts: {
        oauth2: {
          initTokenClient(cfg: { scope: string; callback: (r: { access_token: string; expires_in: number; scope: string }) => void }) {
            return {
              requestAccessToken() {
                state.authCalls += 1;
                cfg.callback({ access_token: `tok-e2e-${state.authCalls}`, expires_in: 3600, scope: cfg.scope });
              },
            };
          },
        },
      },
      picker: { Action: { PICKED: "picked", CANCEL: "cancel" }, ViewId: { SPREADSHEETS: "spreadsheets" }, DocsView: FakeDocsView, PickerBuilder: FakePickerBuilder },
    };
  }, file);
}
