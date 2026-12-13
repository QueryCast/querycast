import { beforeEach, describe, expect, it } from "vitest";
import {
  pickerSize,
  clearGoogleToken,
  DRIVE_FILE_SCOPE,
  fetchPrivateSheetWithAuth,
  getCachedGoogleToken,
  GoogleAuthError,
  listPrivateSheetTabs,
  pickPrivateSheet,
  readGoogleConfig,
  requestGoogleAccessToken,
  setRuntimeGoogleConfig,
  type GisOAuth2,
  type GisTokenClientConfig,
  type GoogleConfig,
  type GoogleDriveDeps,
  type GooglePickerNamespace,
  type PickerCallbackData,
} from "./googleDrive";
import { createFakeSheetsApi } from "../test/fakeSheetsApi";
import { SheetError } from "./sheets";

const TEST_CONFIG: GoogleConfig = {
  clientId: "123456789012-abcdef.apps.googleusercontent.com",
  apiKey: "fake-picker-api-key",
  appId: "123456789012",
};

type FakeGisPlan =
  | { token: string; expiresIn?: number; scope?: string }
  | { error: string; errorDescription?: string }
  | { gisError: string; message?: string };

function fakeGis(plans: FakeGisPlan[]) {
  const configs: GisTokenClientConfig[] = [];
  const prompts: (string | undefined)[] = [];
  let i = 0;
  const oauth2: GisOAuth2 = {
    initTokenClient(config) {
      configs.push(config);
      return {
        requestAccessToken(override) {
          prompts.push(override?.prompt);
          const plan = plans[Math.min(i++, plans.length - 1)]!;
          if ("gisError" in plan) {
            config.error_callback?.({ type: plan.gisError, message: plan.message });
          } else if ("error" in plan) {
            config.callback({ error: plan.error, error_description: plan.errorDescription });
          } else {
            config.callback({
              access_token: plan.token,
              expires_in: plan.expiresIn ?? 3600,
              scope: plan.scope ?? DRIVE_FILE_SCOPE,
            });
          }
        },
      };
    },
  };
  return { oauth2, configs, prompts };
}

function fakePicker(events: PickerCallbackData[], onEvent?: (event: PickerCallbackData) => void) {
  const recorded: {
    views: unknown[];
    oauthToken?: string;
    developerKey?: string;
    appId?: string;
    origin?: string;
    visible?: boolean;
  } = { views: [] };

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
    private cb?: (data: PickerCallbackData) => void;
    addView(view: unknown) {
      recorded.views.push(view);
      return this;
    }
    setOAuthToken(token: string) {
      recorded.oauthToken = token;
      return this;
    }
    setDeveloperKey(key: string) {
      recorded.developerKey = key;
      return this;
    }
    setAppId(appId: string) {
      recorded.appId = appId;
      return this;
    }
    setOrigin(origin: string) {
      recorded.origin = origin;
      return this;
    }
    setTitle() {
      return this;
    }
    setCallback(cb: (data: PickerCallbackData) => void) {
      this.cb = cb;
      return this;
    }
    build() {
      return {
        setVisible: (visible: boolean) => {
          recorded.visible = visible;
          for (const event of events) {
            onEvent?.(event);
            this.cb?.(event);
          }
        },
      };
    }
  }

  const pickerNs: GooglePickerNamespace = {
    Action: { PICKED: "picked", CANCEL: "cancel" },
    ViewId: { SPREADSHEETS: "spreadsheets" },
    DocsView: FakeDocsView,
    PickerBuilder: FakePickerBuilder,
  };
  return { pickerNs, recorded };
}

/** A fake Sheets API holding one private file per id, each with one tab of `region,rev` rows. */
function fakeSheets(rows: Record<string, string[][]> = { "1Priv": [["region", "rev"], ["EMEA", "10"]] }) {
  const google = createFakeSheetsApi(
    Object.fromEntries(Object.entries(rows).map(([id, values]) => [id, { tabs: [{ sheetId: 0, title: "Sheet1", values }] }])),
  );
  /** One read = tab list + values; the auth header of each read's first request. */
  const reads = () => google.calls.filter((c) => c.method === "GET").map((c) => c.auth);
  return { google, fetchImpl: google.fetch, reads };
}

beforeEach(() => {
  clearGoogleToken();
  setRuntimeGoogleConfig(undefined);
});

describe("readGoogleConfig", () => {
  it("returns null when client id or api key is missing", () => {
    expect(readGoogleConfig({})).toBeNull();
    expect(readGoogleConfig({ VITE_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com" })).toBeNull();
    expect(readGoogleConfig({ VITE_GOOGLE_API_KEY: "key-only" })).toBeNull();
    expect(readGoogleConfig({ VITE_GOOGLE_CLIENT_ID: "   ", VITE_GOOGLE_API_KEY: "key" })).toBeNull();
  });

  it("derives appId from the numeric prefix of VITE_GOOGLE_CLIENT_ID", () => {
    expect(
      readGoogleConfig({
        VITE_GOOGLE_CLIENT_ID: "987654321-xyz.apps.googleusercontent.com",
        VITE_GOOGLE_API_KEY: "picker-key",
      }),
    ).toEqual({
      clientId: "987654321-xyz.apps.googleusercontent.com",
      apiKey: "picker-key",
      appId: "987654321",
    });
  });

  it("honours an explicit VITE_GOOGLE_APP_ID override", () => {
    expect(
      readGoogleConfig({
        VITE_GOOGLE_CLIENT_ID: "987654321-xyz.apps.googleusercontent.com",
        VITE_GOOGLE_API_KEY: "picker-key",
        VITE_GOOGLE_APP_ID: "111222333",
      }),
    ).toEqual({
      clientId: "987654321-xyz.apps.googleusercontent.com",
      apiKey: "picker-key",
      appId: "111222333",
    });
  });

  it("uses runtime server config instead of build-time env vars when served by a server", () => {
    const buildEnv = {
      VITE_GOOGLE_CLIENT_ID: "999-build.apps.googleusercontent.com",
      VITE_GOOGLE_API_KEY: "build-key",
    };

    setRuntimeGoogleConfig({ clientId: "123456-server.apps.googleusercontent.com", apiKey: "server-key" });
    expect(readGoogleConfig(buildEnv)).toEqual({
      clientId: "123456-server.apps.googleusercontent.com",
      apiKey: "server-key",
      appId: "123456",
    });

    // When a server has clientId without a Picker apiKey (BigQuery-only server), Sheets Picker stays disabled.
    setRuntimeGoogleConfig({ clientId: "123456-server.apps.googleusercontent.com" });
    expect(readGoogleConfig(buildEnv)).toBeNull();

    // When a server has no Google config, it stays disabled rather than falling back to build-time values.
    setRuntimeGoogleConfig(null);
    expect(readGoogleConfig(buildEnv)).toBeNull();

    // Clearing runtime config restores static build-time behaviour.
    setRuntimeGoogleConfig(undefined);
    expect(readGoogleConfig(buildEnv)).toEqual({
      clientId: "999-build.apps.googleusercontent.com",
      apiKey: "build-key",
      appId: "999",
    });
  });
});

describe("requestGoogleAccessToken", () => {
  it("requests only the per-file drive.file scope and reuses the token until it expires", async () => {
    let clock = 1_000_000;
    const gis = fakeGis([
      { token: "tok-1", expiresIn: 3600 },
      { token: "tok-2", expiresIn: 3600 },
    ]);
    const deps: GoogleDriveDeps = {
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      now: () => clock,
    };

    expect(await requestGoogleAccessToken({ deps })).toBe("tok-1");
    expect(gis.configs).toHaveLength(1);
    expect(gis.configs[0]!.client_id).toBe(TEST_CONFIG.clientId);
    expect(gis.configs[0]!.scope).toBe(DRIVE_FILE_SCOPE);
    expect(getCachedGoogleToken(() => clock)).toBe("tok-1");

    clock += 30 * 60_000;
    expect(await requestGoogleAccessToken({ deps })).toBe("tok-1");
    expect(gis.configs).toHaveLength(1);

    clock += 30 * 60_000;
    expect(getCachedGoogleToken(() => clock)).toBeNull();
    expect(await requestGoogleAccessToken({ deps })).toBe("tok-2");
    expect(gis.configs).toHaveLength(2);
  });

  it("rejects with not-configured when build-time credentials are absent", async () => {
    const err = await requestGoogleAccessToken({ deps: { config: null } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("not-configured");
  });

  it("maps popup close and access_denied to cancelled, and popup_failed_to_open to popup-blocked", async () => {
    const closed = fakeGis([{ gisError: "popup_closed" }]);
    const err1 = await requestGoogleAccessToken({
      deps: { config: TEST_CONFIG, loadGis: async () => closed.oauth2 },
    }).catch((e: unknown) => e);
    expect(err1).toMatchObject({ code: "cancelled" });

    const denied = fakeGis([{ error: "access_denied" }]);
    const err2 = await requestGoogleAccessToken({
      deps: { config: TEST_CONFIG, loadGis: async () => denied.oauth2 },
    }).catch((e: unknown) => e);
    expect(err2).toMatchObject({ code: "cancelled" });

    const blocked = fakeGis([{ gisError: "popup_failed_to_open" }]);
    const err3 = await requestGoogleAccessToken({
      deps: { config: TEST_CONFIG, loadGis: async () => blocked.oauth2 },
    }).catch((e: unknown) => e);
    expect(err3).toMatchObject({ code: "popup-blocked" });
  });

  it("rejects if the user granted a response without the drive.file scope", async () => {
    const gis = fakeGis([{ token: "tok-noscope", scope: "openid email" }]);
    const err = await requestGoogleAccessToken({
      deps: { config: TEST_CONFIG, loadGis: async () => gis.oauth2 },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("auth-failed");
  });
});

describe("pickPrivateSheet", () => {
  it("opens the Google Picker for spreadsheets with token, API key, and appId and returns the picked sheet", async () => {
    const gis = fakeGis([{ token: "tok-pick" }]);
    const picker = fakePicker([
      { action: "loaded" },
      { action: "picked", docs: [{ id: "1PrivSheet_abc", name: "Q4 Pipeline" }] },
    ]);

    const picked = await pickPrivateSheet({
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      loadPicker: async () => picker.pickerNs,
      origin: "https://reports.example.com",
    });

    expect(picked).toEqual({ id: "1PrivSheet_abc", name: "Q4 Pipeline" });
    expect(picker.recorded.oauthToken).toBe("tok-pick");
    expect(picker.recorded.developerKey).toBe(TEST_CONFIG.apiKey);
    expect(picker.recorded.appId).toBe(TEST_CONFIG.appId);
    expect(picker.recorded.origin).toBe("https://reports.example.com");
    expect(picker.recorded.visible).toBe(true);
    expect(picker.recorded.views).toHaveLength(1);
  });

  it("returns null when the user cancels the picker", async () => {
    const gis = fakeGis([{ token: "tok-cancel" }]);
    const picker = fakePicker([{ action: "cancel" }]);

    const picked = await pickPrivateSheet({
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      loadPicker: async () => picker.pickerNs,
    });
    expect(picked).toBeNull();
  });

  it("with Google connected on the server, opens the Picker with the server's token and keeps it for reading the pick", async () => {
    const gis = fakeGis([{ token: "tok-own-sign-in" }]);
    const picker = fakePicker([{ action: "picked", docs: [{ id: "1Priv", name: "Q4" }] }]);
    const { fetchImpl, reads } = fakeSheets();
    const deps: GoogleDriveDeps = {
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      loadPicker: async () => picker.pickerNs,
      fetchImpl,
      pickerToken: async () => ({ accessToken: "ya29.from-server", expiresIn: 3599 }),
    };

    expect(await pickPrivateSheet(deps)).toEqual({ id: "1Priv", name: "Q4" });
    expect(picker.recorded.oauthToken).toBe("ya29.from-server");
    expect(gis.configs).toEqual([]);
    // Listing the picked file's tabs uses the same token, without signing in here.
    await listPrivateSheetTabs("1Priv", { interactive: true, deps });
    expect(reads()).toEqual(["Bearer ya29.from-server"]);
    expect(gis.configs).toEqual([]);
  });

  it("with Google connect on, cancelling its sign-in cancels the pick without opening the Picker", async () => {
    const gis = fakeGis([{ token: "tok-own-sign-in" }]);
    const picker = fakePicker([{ action: "picked", docs: [{ id: "1Priv", name: "Q4" }] }]);
    const picked = await pickPrivateSheet({
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      loadPicker: async () => picker.pickerNs,
      pickerToken: async () => null,
    });
    expect(picked).toBeNull();
    expect(picker.recorded.visible).toBeUndefined();
    expect(gis.configs).toEqual([]);
    expect(getCachedGoogleToken()).toBeNull();
  });
});

describe("fetchPrivateSheetWithAuth", () => {
  const PRIV = { id: "1Priv", published: false, private: true } as const;

  it("does not prompt GIS during a non-interactive refresh when no valid token is cached", async () => {
    const gis = fakeGis([{ token: "should-not-be-requested" }]);
    const { google, fetchImpl } = fakeSheets();

    const err = await fetchPrivateSheetWithAuth(PRIV, {
      interactive: false,
      deps: { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl },
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("sign-in-required");
    expect(gis.configs).toHaveLength(0);
    expect(google.calls).toHaveLength(0);
  });

  it("reuses a valid cached token during a non-interactive refresh without prompting", async () => {
    const gis = fakeGis([{ token: "tok-cached" }]);
    const { fetchImpl, reads } = fakeSheets();
    const deps: GoogleDriveDeps = { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl };

    await requestGoogleAccessToken({ deps });
    const csv = await fetchPrivateSheetWithAuth(PRIV, { interactive: false, deps });

    expect(csv).toBe("region,rev\nEMEA,10\n");
    expect(gis.configs).toHaveLength(1);
    expect(reads()).toEqual(["Bearer tok-cached"]);
  });

  it("prompts sign-in on interactive refresh when the token has expired, and retries once if Google rejects a stale token with 401", async () => {
    const gis = fakeGis([{ token: "tok-stale" }, { token: "tok-fresh" }]);
    const { google, fetchImpl, reads } = fakeSheets({ "1Priv": [["region", "rev"], ["APAC", "42"]] });
    google.validTokens.add("tok-fresh");
    const deps: GoogleDriveDeps = { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl };

    await requestGoogleAccessToken({ deps });
    const csv = await fetchPrivateSheetWithAuth(PRIV, { interactive: true, deps });

    expect(csv).toBe("region,rev\nAPAC,42\n");
    expect(gis.configs).toHaveLength(2);
    expect(reads()).toEqual(["Bearer tok-stale", "Bearer tok-fresh"]);
    expect(getCachedGoogleToken()).toBe("tok-fresh");
  });

  it("clears the cached token without prompting if a non-interactive refresh gets 401", async () => {
    const gis = fakeGis([{ token: "tok-revoked" }]);
    const { google, fetchImpl } = fakeSheets();
    google.validTokens.add("some-other-token");
    const deps: GoogleDriveDeps = { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl };

    await requestGoogleAccessToken({ deps });
    const err = await fetchPrivateSheetWithAuth(PRIV, { interactive: false, deps }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("sign-in-required");
    expect(getCachedGoogleToken()).toBeNull();
    expect(gis.configs).toHaveLength(1);
  });

  it("surfaces non-auth Google errors as SheetError without re-prompting", async () => {
    const gis = fakeGis([{ token: "tok-ok" }]);
    const { google, fetchImpl } = fakeSheets();
    google.fail = { status: 500 };
    const deps: GoogleDriveDeps = { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl };

    await requestGoogleAccessToken({ deps });
    const err = await fetchPrivateSheetWithAuth(PRIV, { interactive: true, deps }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SheetError);
    expect(err).not.toBeInstanceOf(GoogleAuthError);
    expect(gis.configs).toHaveLength(1);
  });

  it("opens Picker focused on the one file when Google says the app may not read it yet, then retries live", async () => {
    const gis = fakeGis([{ token: "tok-viewer" }]);
    const { google, fetchImpl, reads } = fakeSheets({ "1PrivViewer": [["region", "revenue"], ["EMEA", "50"]] });
    google.fail = { status: 404 };
    const picker = fakePicker(
      [
        { action: "loaded" },
        { action: "picked", docs: [{ id: "1PrivViewer", name: "Team Revenue" }] },
      ],
      (event) => {
        if (event.action === "picked") google.fail = null;
      },
    );

    const deps: GoogleDriveDeps = {
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      loadPicker: async () => picker.pickerNs,
      fetchImpl,
      origin: "https://reports.example.com",
    };

    const csv = await fetchPrivateSheetWithAuth(
      { id: "1PrivViewer", published: false, private: true, dataCredentials: "viewer" },
      { interactive: true, deps },
    );

    expect(csv).toBe("region,revenue\nEMEA,50\n");
    expect(gis.configs).toHaveLength(1);
    expect(reads()).toEqual(["Bearer tok-viewer", "Bearer tok-viewer"]);
    expect(picker.recorded.visible).toBe(true);
    expect(picker.recorded.oauthToken).toBe("tok-viewer");
    expect(picker.recorded.appId).toBe(TEST_CONFIG.appId);
    expect((picker.recorded.views[0] as { fileIds?: string }).fileIds).toBe("1PrivViewer");
  });

  it("reports grant-required without opening Picker during a non-interactive fetch", async () => {
    const gis = fakeGis([{ token: "tok-viewer" }]);
    let pickerLoaded = false;
    const { google, fetchImpl } = fakeSheets();
    google.fail = { status: 403 };
    const deps: GoogleDriveDeps = {
      config: TEST_CONFIG,
      loadGis: async () => gis.oauth2,
      loadPicker: async () => {
        pickerLoaded = true;
        return fakePicker([]).pickerNs;
      },
      fetchImpl,
    };

    await requestGoogleAccessToken({ deps });
    const err = await fetchPrivateSheetWithAuth({ ...PRIV, dataCredentials: "viewer" }, { interactive: false, deps }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("grant-required");
    expect(pickerLoaded).toBe(false);
  });

  it("reports no-access with 'You don't have access to this sheet' when Picker is cancelled or Google still denies", async () => {
    const gis = fakeGis([{ token: "tok-viewer" }]);
    const ref = { id: "1NoAccess", published: false, private: true, dataCredentials: "viewer" } as const;

    for (const status of [404, 403]) {
      const { google, fetchImpl } = fakeSheets({ "1NoAccess": [["a"], ["1"]] });
      google.fail = { status };

      // Viewer without access cannot pick the file and closes Picker.
      const cancelled = fakePicker([{ action: "cancel" }]);
      const errCancel = await fetchPrivateSheetWithAuth(ref, {
        interactive: true,
        deps: { config: TEST_CONFIG, loadGis: async () => gis.oauth2, loadPicker: async () => cancelled.pickerNs, fetchImpl },
      }).catch((e: unknown) => e);
      expect(errCancel).toBeInstanceOf(GoogleAuthError);
      expect((errCancel as GoogleAuthError).code).toBe("no-access");
      expect((errCancel as Error).message).toContain("You don't have access to this sheet");
      expect((cancelled.recorded.views[0] as { fileIds?: string }).fileIds).toBe("1NoAccess");

      // Picker returns picked, but Google still denies.
      const pickedStillDenied = fakePicker([{ action: "picked", docs: [{ id: "1NoAccess", name: "Secret" }] }]);
      const errStillDenied = await fetchPrivateSheetWithAuth(ref, {
        interactive: true,
        deps: { config: TEST_CONFIG, loadGis: async () => gis.oauth2, loadPicker: async () => pickedStillDenied.pickerNs, fetchImpl },
      }).catch((e: unknown) => e);
      expect(errStillDenied).toBeInstanceOf(GoogleAuthError);
      expect((errStillDenied as GoogleAuthError).code).toBe("no-access");
      expect((errStillDenied as Error).message).toContain("You don't have access to this sheet");
    }
  });

  it("reads the source's tab and range, and a source without a tab id reads the first tab", async () => {
    const gis = fakeGis([{ token: "tok" }]);
    const google = createFakeSheetsApi({
      "1Tabs": {
        tabs: [
          { sheetId: 0, title: "Notes", values: [["note"], ["hi"]] },
          { sheetId: 512, title: "Sales", values: [["skip"], ["region", "rev"], ["EMEA", "10"]] },
        ],
      },
    });
    const deps: GoogleDriveDeps = { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl: google.fetch };
    await requestGoogleAccessToken({ deps });

    const ref = { id: "1Tabs", published: false, private: true } as const;
    expect(await fetchPrivateSheetWithAuth({ ...ref, gid: "512", range: "A2:B" }, { interactive: false, deps })).toBe("region,rev\nEMEA,10\n");
    expect(await fetchPrivateSheetWithAuth(ref, { interactive: false, deps })).toBe("note\nhi\n");
  });

  it("reports not-configured on non-interactive fetch when Google config is absent", async () => {
    const err = await fetchPrivateSheetWithAuth(PRIV, { interactive: false, deps: { config: null } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("not-configured");
  });
});

describe("listPrivateSheetTabs", () => {
  it("signs in when needed and lists the picked file's tabs", async () => {
    const gis = fakeGis([{ token: "tok-tabs" }]);
    const google = createFakeSheetsApi({
      "1Tabs": { tabs: [{ sheetId: 0, title: "Notes", values: [] }, { sheetId: 512, title: "Sales", values: [] }] },
    });
    const deps: GoogleDriveDeps = { config: TEST_CONFIG, loadGis: async () => gis.oauth2, fetchImpl: google.fetch };

    const tabs = await listPrivateSheetTabs("1Tabs", { interactive: true, deps });

    expect(tabs).toEqual([
      { sheetId: 0, title: "Notes" },
      { sheetId: 512, title: "Sales" },
    ]);
    expect(gis.configs).toHaveLength(1);
    expect(google.calls.map((c) => c.auth)).toEqual(["Bearer tok-tabs"]);
  });
});

describe("pickerSize", () => {
  it("keeps Google's default size when the viewport has room", () => {
    expect(pickerSize(1920, 1080)).toEqual([1051, 650]);
  });
  it("shrinks to leave a margin inside a smaller viewport", () => {
    expect(pickerSize(900, 600)).toEqual([868, 568]);
  });
});
