/**
 * Requests only the `drive.file` scope (per-file access to sheets the user picks). Access tokens stay in memory only and
 * are never persisted to the document or storage.
 */
import type { SheetRef } from "../document/types";
import { GoogleAuthError, NO_ACCESS_MESSAGE, type GoogleAuthErrorCode } from "./sheetErrors";
import { fetchSheetTable, listSheetTabs, type SheetTab } from "./sheetsApi";
import { textTableToCsv } from "./sheetValues";

export { GoogleAuthError, NO_ACCESS_MESSAGE, type GoogleAuthErrorCode, type SheetTab };

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
const GAPI_SCRIPT_URL = "https://apis.google.com/js/api.js";
const TOKEN_EXPIRY_SKEW_MS = 60_000;

export type GoogleConfig = {
  clientId: string;
  apiKey: string;
  /** Numeric Google Cloud project number; required by Picker for `drive.file` grants. Derived from `clientId` when omitted. */
  appId?: string;
};

export type PickedSheet = {
  id: string;
  name: string;
};

export type GisTokenResponse = {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
  error_description?: string;
};

export type GisError = {
  type: string;
  message?: string;
};

export type GisTokenClientConfig = {
  client_id: string;
  scope: string;
  callback: (response: GisTokenResponse) => void;
  error_callback?: (error: GisError) => void;
};

export type GisTokenClient = {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
};

export type GisOAuth2 = {
  initTokenClient: (config: GisTokenClientConfig) => GisTokenClient;
  revoke?: (token: string, done?: () => void) => void;
};

export type PickerDocument = {
  id?: string;
  name?: string;
  mimeType?: string;
};

export type PickerCallbackData = {
  action: string;
  docs?: PickerDocument[];
};

export type PickerInstance = {
  setVisible: (visible: boolean) => void;
};

export type PickerDocsView = {
  setIncludeFolders?: (include: boolean) => PickerDocsView;
  setMimeTypes?: (mimeTypes: string) => PickerDocsView;
  setFileIds?: (fileIds: string) => PickerDocsView;
};

export type PickerBuilderInstance = {
  addView: (view: unknown) => PickerBuilderInstance;
  setOAuthToken: (token: string) => PickerBuilderInstance;
  setDeveloperKey: (key: string) => PickerBuilderInstance;
  setAppId: (appId: string) => PickerBuilderInstance;
  setOrigin?: (origin: string) => PickerBuilderInstance;
  setSize?: (width: number, height: number) => PickerBuilderInstance;
  setTitle?: (title: string) => PickerBuilderInstance;
  setCallback: (cb: (data: PickerCallbackData) => void) => PickerBuilderInstance;
  build: () => PickerInstance;
};

export type GooglePickerNamespace = {
  Action: { PICKED: string; CANCEL: string };
  ViewId: { SPREADSHEETS: string };
  DocsView?: new (viewId?: string) => unknown;
  PickerBuilder: new () => PickerBuilderInstance;
};

type GoogleGlobals = {
  google?: {
    accounts?: { oauth2?: GisOAuth2 };
    picker?: GooglePickerNamespace;
  };
  gapi?: {
    load: (
      api: string,
      opts: { callback: () => void; onerror?: () => void; timeout?: number; ontimeout?: () => void },
    ) => void;
  };
  __qcGoogleConfig?: GoogleConfig | null;
};

export type GoogleDriveDeps = {
  config?: GoogleConfig | null;
  loadGis?: () => Promise<GisOAuth2>;
  loadPicker?: () => Promise<GooglePickerNamespace>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  origin?: string;
  /** Replaces the Picker's token source set with `setPickerTokenSource` (`null`: this page's own sign-in). */
  pickerToken?: PickerTokenSource | null;
};

/** Where the Picker gets a token other than this page's own sign-in. `null` result: the person cancelled. */
export type PickerTokenSource = () => Promise<{ accessToken: string; expiresIn: number } | null>;
let pickerTokenSource: PickerTokenSource | null = null;

/**
 * With Google connected on the server, the Picker takes its token from there, so an author signs in once, when
 * connecting, rather than on every page load. `null` restores this page's own `drive.file` sign-in.
 */
export function setPickerTokenSource(source: PickerTokenSource | null): void {
  pickerTokenSource = source;
}

const NOT_CONFIGURED_MESSAGE =
  "Private Google Sheets are not configured for this server or build.";

/**
 * `undefined`: static app (build-time `VITE_GOOGLE_*` env vars). `null`: the server has no Google config, so private
 * sheets stay hidden, never falling back to build-time values.
 */
let runtimeGoogleConfig: GoogleConfig | null | undefined = undefined;

function normalizeGoogleConfig(raw: { clientId?: string; apiKey?: string; appId?: string } | null): GoogleConfig | null {
  if (!raw) return null;
  const clientId = raw.clientId?.trim() ?? "";
  const apiKey = raw.apiKey?.trim() ?? "";
  if (!clientId || !apiKey) return null;
  const explicitAppId = raw.appId?.trim();
  const derivedAppId = /^(\d+)-/.exec(clientId)?.[1];
  const appId = explicitAppId || derivedAppId;
  return appId ? { clientId, apiKey, appId } : { clientId, apiKey };
}

export function setRuntimeGoogleConfig(config: { clientId: string; apiKey?: string; appId?: string } | null | undefined): void {
  runtimeGoogleConfig = config === undefined ? undefined : normalizeGoogleConfig(config);
}

/** A dev override (`window.__qcGoogleConfig`), then the server's `/api/config`, then build-time env vars on the static app. */
export function readGoogleConfig(env?: Record<string, string | undefined>): GoogleConfig | null {
  if (!env && import.meta.env.DEV) {
    const devOverride = (globalThis as GoogleGlobals).__qcGoogleConfig;
    if (devOverride !== undefined) return normalizeGoogleConfig(devOverride);
  }
  if (runtimeGoogleConfig !== undefined) return runtimeGoogleConfig;
  const source = env ?? (import.meta.env as Record<string, string | undefined>);
  return normalizeGoogleConfig({
    clientId: source.VITE_GOOGLE_CLIENT_ID,
    apiKey: source.VITE_GOOGLE_API_KEY,
    appId: source.VITE_GOOGLE_APP_ID,
  });
}

function resolveConfig(deps?: GoogleDriveDeps): GoogleConfig {
  const config = deps?.config !== undefined ? deps.config : readGoogleConfig();
  if (!config) throw new GoogleAuthError("not-configured", NOT_CONFIGURED_MESSAGE);
  return config;
}

const scriptPromises = new Map<string, Promise<void>>();

function loadScriptOnce(src: string): Promise<void> {
  if (typeof document === "undefined") {
    return Promise.reject(new GoogleAuthError("auth-failed", "Google sign-in requires a browser environment."));
  }
  const existing = scriptPromises.get(src);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const existingEl = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
    if (existingEl?.dataset.qcLoaded === "true") {
      resolve();
      return;
    }
    const script = existingEl ?? document.createElement("script");
    script.src = src;
    script.async = true;
    script.defer = true;
    const onLoad = () => {
      script.dataset.qcLoaded = "true";
      resolve();
    };
    const onError = () => {
      scriptPromises.delete(src);
      reject(new GoogleAuthError("auth-failed", "Could not load Google sign-in scripts. Check your connection or ad blocker."));
    };
    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });
    if (!existingEl) document.head.appendChild(script);
  });
  scriptPromises.set(src, promise);
  return promise;
}

async function loadGisBrowser(): Promise<GisOAuth2> {
  const g = globalThis as GoogleGlobals;
  if (g.google?.accounts?.oauth2) return g.google.accounts.oauth2;
  await loadScriptOnce(GIS_SCRIPT_URL);
  const oauth2 = g.google?.accounts?.oauth2;
  if (!oauth2) throw new GoogleAuthError("auth-failed", "Google Identity Services failed to initialise.");
  return oauth2;
}

async function loadPickerBrowser(): Promise<GooglePickerNamespace> {
  const g = globalThis as GoogleGlobals;
  if (g.google?.picker) return g.google.picker;
  if (!g.gapi) await loadScriptOnce(GAPI_SCRIPT_URL);
  if (g.google?.picker) return g.google.picker;
  if (!g.gapi) throw new GoogleAuthError("auth-failed", "Google Picker failed to initialise.");
  await new Promise<void>((resolve, reject) => {
    g.gapi!.load("picker", {
      callback: () => resolve(),
      onerror: () => reject(new GoogleAuthError("auth-failed", "Could not load the Google Picker library.")),
      timeout: 15_000,
      ontimeout: () => reject(new GoogleAuthError("auth-failed", "Loading Google Picker timed out.")),
    });
  });
  const picker = g.google?.picker;
  if (!picker) throw new GoogleAuthError("auth-failed", "Google Picker failed to initialise.");
  return picker;
}

/** So sign-in popups open synchronously on click: browsers block popups opened after an await. */
export function preloadGoogleClients(): void {
  if (!readGoogleConfig()) return;
  void loadGisBrowser().catch(() => {});
  void loadPickerBrowser().catch(() => {});
}

type CachedToken = { accessToken: string; expiresAt: number };
let cachedToken: CachedToken | null = null;

export function getCachedGoogleToken(now: () => number = Date.now): string | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAt - TOKEN_EXPIRY_SKEW_MS <= now()) {
    cachedToken = null;
    return null;
  }
  return cachedToken.accessToken;
}

export function clearGoogleToken(): void {
  cachedToken = null;
}

export async function requestGoogleAccessToken(
  opts: { forcePrompt?: boolean; deps?: GoogleDriveDeps } = {},
): Promise<string> {
  const now = opts.deps?.now ?? Date.now;
  if (!opts.forcePrompt) {
    const existing = getCachedGoogleToken(now);
    if (existing) return existing;
  }
  const config = resolveConfig(opts.deps);
  const oauth2 = await (opts.deps?.loadGis ?? loadGisBrowser)();

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const client = oauth2.initTokenClient({
      client_id: config.clientId,
      scope: DRIVE_FILE_SCOPE,
      callback: (response) => {
        if (response.error) {
          if (response.error === "access_denied") {
            finish(() => reject(new GoogleAuthError("cancelled", "Google sign-in was cancelled.")));
          } else {
            finish(() =>
              reject(
                new GoogleAuthError(
                  "auth-failed",
                  response.error_description || `Google sign-in failed (${response.error}).`,
                ),
              ),
            );
          }
          return;
        }
        if (!response.access_token) {
          finish(() => reject(new GoogleAuthError("auth-failed", "Google sign-in did not return an access token.")));
          return;
        }
        if (response.scope && !response.scope.split(/\s+/).includes(DRIVE_FILE_SCOPE)) {
          finish(() =>
            reject(
              new GoogleAuthError(
                "auth-failed",
                "QueryCast needs access to the Google Sheets you pick. Please grant Drive file access and try again.",
              ),
            ),
          );
          return;
        }
        const expiresInSec = Number(response.expires_in) || 3600;
        cachedToken = {
          accessToken: response.access_token,
          expiresAt: now() + expiresInSec * 1000,
        };
        finish(() => resolve(response.access_token!));
      },
      error_callback: (err) => {
        if (err.type === "popup_closed") {
          finish(() => reject(new GoogleAuthError("cancelled", "Google sign-in was cancelled.")));
        } else if (err.type === "popup_failed_to_open") {
          finish(() =>
            reject(
              new GoogleAuthError(
                "popup-blocked",
                "Your browser blocked the Google sign-in popup. Allow popups for this site and try again.",
              ),
            ),
          );
        } else {
          finish(() => reject(new GoogleAuthError("auth-failed", err.message || "Google sign-in failed.")));
        }
      },
    });

    client.requestAccessToken({ prompt: "" });
  });
}

/**
 * The Picker's token: from the token source when one is set (kept in the token cache, so reading the picked file uses it
 * too), otherwise this page's own sign-in. `null` when the person cancelled.
 */
async function pickerAccessToken(deps?: GoogleDriveDeps): Promise<string | null> {
  const source = deps?.pickerToken !== undefined ? deps.pickerToken : pickerTokenSource;
  if (!source) return requestGoogleAccessToken({ deps });
  const token = await source();
  if (!token) return null;
  const now = deps?.now ?? Date.now;
  cachedToken = { accessToken: token.accessToken, expiresAt: now() + (token.expiresIn || 3600) * 1000 };
  return token.accessToken;
}

export async function pickPrivateSheet(deps?: GoogleDriveDeps): Promise<PickedSheet | null> {
  const config = resolveConfig(deps);
  // Start loading the Picker script immediately while GIS sign-in runs so sign-in stays inside the user click gesture.
  const pickerPromise = (deps?.loadPicker ?? loadPickerBrowser)();
  // Avoid an unhandled rejection if sign-in fails before picker finishes loading.
  pickerPromise.catch(() => {});

  const accessToken = await pickerAccessToken(deps);
  if (accessToken === null) return null;
  const pickerNs = await pickerPromise;

  const view = pickerNs.DocsView
    ? new pickerNs.DocsView(pickerNs.ViewId.SPREADSHEETS)
    : pickerNs.ViewId.SPREADSHEETS;

  return new Promise<PickedSheet | null>((resolve) => {
    let settled = false;
    const done = (result: PickedSheet | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const builder = new pickerNs.PickerBuilder()
      .addView(view)
      .setOAuthToken(accessToken)
      .setDeveloperKey(config.apiKey);
    if (config.appId) builder.setAppId(config.appId);
    const origin = deps?.origin ?? (typeof window !== "undefined" ? window.location.origin : undefined);
    if (origin && builder.setOrigin) builder.setOrigin(origin);
    if (builder.setSize && typeof window !== "undefined") builder.setSize(...pickerSize(window.innerWidth, window.innerHeight));
    if (builder.setTitle) builder.setTitle("Select a Google Sheet");

    builder
      .setCallback((data) => {
        if (data.action === pickerNs.Action.PICKED) {
          const doc = data.docs?.[0];
          if (!doc?.id) {
            done(null);
            return;
          }
          done({ id: doc.id, name: doc.name?.trim() || "Google Sheet" });
        } else if (data.action === pickerNs.Action.CANCEL) {
          done(null);
        }
      })
      .build()
      .setVisible(true);
  });
}

/** Google Picker's default size (1051 x 650) shrunk to leave a 32 px margin inside a smaller viewport. */
export function pickerSize(viewportWidth: number, viewportHeight: number): [number, number] {
  return [Math.max(320, Math.min(1051, viewportWidth - 32)), Math.max(320, Math.min(650, viewportHeight - 32))];
}

/** With `drive.file`, a viewer grants access to a file only by picking it, so the Picker is focused on that one file. */
export async function grantPrivateSheetAccess(
  fileId: string,
  accessToken: string,
  deps?: GoogleDriveDeps,
): Promise<boolean> {
  const config = resolveConfig(deps);
  const pickerNs = await (deps?.loadPicker ?? loadPickerBrowser)();

  const view = pickerNs.DocsView
    ? new pickerNs.DocsView(pickerNs.ViewId.SPREADSHEETS)
    : pickerNs.ViewId.SPREADSHEETS;
  if (typeof view === "object" && view !== null && "setFileIds" in view && typeof (view as PickerDocsView).setFileIds === "function") {
    (view as PickerDocsView).setFileIds!(fileId);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (granted: boolean) => {
      if (settled) return;
      settled = true;
      resolve(granted);
    };

    const builder = new pickerNs.PickerBuilder()
      .addView(view)
      .setOAuthToken(accessToken)
      .setDeveloperKey(config.apiKey);
    if (config.appId) builder.setAppId(config.appId);
    const origin = deps?.origin ?? (typeof window !== "undefined" ? window.location.origin : undefined);
    if (origin && builder.setOrigin) builder.setOrigin(origin);
    if (builder.setSize && typeof window !== "undefined") builder.setSize(...pickerSize(window.innerWidth, window.innerHeight));
    if (builder.setTitle) builder.setTitle("Grant access to Google Sheet");

    builder
      .setCallback((data) => {
        if (data.action === pickerNs.Action.PICKED) {
          done(Boolean(data.docs?.some((doc) => doc.id === fileId)));
        } else if (data.action === pickerNs.Action.CANCEL) {
          done(false);
        }
      })
      .build()
      .setVisible(true);
  });
}

export async function fetchPrivateSheetCsv(
  ref: Pick<SheetRef, "id" | "gid" | "range">,
  accessToken: string,
  fetchImpl?: typeof fetch,
): Promise<string> {
  return textTableToCsv((await fetchSheetTable(ref, accessToken, fetchImpl)).table);
}

/**
 * `interactive: false` (a background open) uses a cached token only and never opens sign-in or the Picker: popups need a
 * user click. `interactive: true` signs in on a missing or rejected token (retrying once), and opens the Picker on
 * `fileId` when Google says this app may not read the file yet.
 */
async function withPrivateSheetAuth<T>(
  fileId: string,
  opts: { interactive: boolean; deps?: GoogleDriveDeps },
  request: (accessToken: string) => Promise<T>,
): Promise<T> {
  const deps = opts.deps;
  resolveConfig(deps);
  const now = deps?.now ?? Date.now;
  let token = getCachedGoogleToken(now);
  let usedCachedToken = token !== null;

  if (!token) {
    if (!opts.interactive) {
      throw new GoogleAuthError("sign-in-required", "Sign in with Google to refresh this sheet.");
    }
    token = await requestGoogleAccessToken({ deps });
    usedCachedToken = false;
  }

  const requestWithRetry = async (currentToken: string, canRetryAuth: boolean): Promise<T> => {
    try {
      return await request(currentToken);
    } catch (e) {
      if (!(e instanceof GoogleAuthError) || e.code !== "sign-in-required") throw e;
      clearGoogleToken();
      if (!opts.interactive || !canRetryAuth) throw e;
      const freshToken = await requestGoogleAccessToken({ forcePrompt: true, deps });
      return request(freshToken);
    }
  };

  try {
    return await requestWithRetry(token, usedCachedToken);
  } catch (e) {
    if (!(e instanceof GoogleAuthError) || e.code !== "grant-required" || !opts.interactive) throw e;
    const activeToken = getCachedGoogleToken(now) ?? token;
    const granted = await grantPrivateSheetAccess(fileId, activeToken, deps);
    if (!granted) throw new GoogleAuthError("no-access", NO_ACCESS_MESSAGE);
    try {
      return await request(activeToken);
    } catch (retryErr) {
      if (retryErr instanceof GoogleAuthError && (retryErr.code === "grant-required" || retryErr.code === "no-access")) {
        throw new GoogleAuthError("no-access", NO_ACCESS_MESSAGE);
      }
      throw retryErr;
    }
  }
}

export function fetchPrivateSheetWithAuth(ref: SheetRef, opts: { interactive: boolean; deps?: GoogleDriveDeps }): Promise<string> {
  return withPrivateSheetAuth(ref.id, opts, (token) => fetchPrivateSheetCsv(ref, token, opts.deps?.fetchImpl));
}

export function listPrivateSheetTabs(fileId: string, opts: { interactive: boolean; deps?: GoogleDriveDeps }): Promise<SheetTab[]> {
  return withPrivateSheetAuth(fileId, opts, (token) => listSheetTabs(fileId, token, opts.deps?.fetchImpl));
}
