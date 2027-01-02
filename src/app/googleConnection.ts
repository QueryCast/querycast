import { isBrokenReason, type BrokenReason } from "../data/refreshRules";
import type { AccessToken } from "../data/sheetsApi";

export type BrokenSource = {
  reportId: string;
  reportName: string;
  dataSourceId: string;
  sourceName: string;
  reason: BrokenReason;
  kind?: "bigquery";
  /** `reportId` is a saved source, which has a page of its own. */
  saved?: true;
};

export type GoogleConnection =
  | { connected: false; shared: boolean }
  | {
      connected: true;
      shared: boolean;
      email: string;
      status: "active" | "broken";
      connectedAt: string;
      scopes: string[];
      brokenSources: BrokenSource[];
    };

export type ReplaceAccountRequest = { email: string; previousEmail: string; breaks: number };

export type ConnectResult = {
  email: string;
  scopes?: string[];
  broke?: number;
  /** Present for Sheets connections; omitted for BigQuery connections so BigQuery tokens never reach the browser. */
  accessToken?: string;
  expiresIn?: number;
};

export type ConfirmReplace = (request: ReplaceAccountRequest) => Promise<ConnectResult | null>;

export type GoogleConnectionDeps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
};

export type ConnectFlow = { kind: "popup" | "redirect"; getCode(): Promise<string | null> };

export type { AccessToken };

export class GoogleConnectionError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "GoogleConnectionError";
  }
}

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const BIGQUERY_READONLY_SCOPE = "https://www.googleapis.com/auth/bigquery.readonly";
export const CONNECT_SCOPE = `openid ${DRIVE_FILE_SCOPE}`;
export const BIGQUERY_CONNECT_SCOPE = `openid email ${BIGQUERY_READONLY_SCOPE}`;
export type GoogleConnectPurpose = "sheets" | "bigquery";

export type ConnectGoogleOptions = {
  purpose?: GoogleConnectPurpose;
  confirmReplace?: ConfirmReplace | null;
};

export type GisPopupFlowOptions = {
  scope?: string;
  includeGrantedScopes?: boolean;
};

// Cached connection state learned at open; when "needs-connect", a pick opens Google's popup synchronously inside the click gesture.
let known: "connected" | "needs-connect" | null = null;
let knownDriveScope: boolean | null = null;
export const knownConnection = () => known;
export const knownHasDriveScope = () => knownDriveScope;
export function noteConnectionBroken(): void {
  known = "needs-connect";
  knownDriveScope = false;
}
export function forgetKnownConnection(): void {
  known = null;
  knownDriveScope = null;
}

async function call(deps: GoogleConnectionDeps, path: string, options: { method?: "GET" | "POST" | "DELETE"; body?: unknown } = {}): Promise<unknown> {
  const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
  const headers = new Headers();
  if (method !== "GET") {
    // With a same-origin `Origin`, this is how the server tells the app's own requests from another site's.
    headers.set("x-requested-with", "QueryCast");
  }
  if (options.body !== undefined) headers.set("content-type", "application/json");
  let res: Response;
  try {
    res = await deps.fetch(path, {
      ...(method !== "GET" && { method }),
      headers,
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    });
  } catch {
    throw new GoogleConnectionError("Couldn't reach the server. Check your connection and try again.");
  }
  if (res.status === 204) return null;
  const json = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
  if (!res.ok) {
    const message = typeof json?.error === "string" ? json.error : `The server answered ${res.status}. Try again.`;
    throw new GoogleConnectionError(message, typeof json?.code === "string" ? json.code : undefined, json && typeof json === "object" ? json : {});
  }
  return json;
}

export async function loadGoogleConnection(deps: GoogleConnectionDeps): Promise<GoogleConnection> {
  const body = (await call(deps, "/api/google/connection")) as
    | Partial<Omit<GoogleConnection, "brokenSources" | "scopes"> & { email: string; status: string; connectedAt: string; scopes: unknown; brokenSources: unknown }>
    | null;
  const shared = body?.shared === true;
  const active = Boolean(body?.connected && body.status !== "broken");
  known = active ? "connected" : "needs-connect";
  if (!body?.connected) {
    knownDriveScope = false;
    return { connected: false, shared };
  }
  const scopes = readScopes(body.scopes);
  knownDriveScope = !active ? false : Array.isArray(body.scopes) ? scopes.includes(DRIVE_FILE_SCOPE) : null;
  return {
    connected: true,
    shared,
    email: typeof body.email === "string" ? body.email : "",
    status: body.status === "broken" ? "broken" : "active",
    connectedAt: typeof body.connectedAt === "string" ? body.connectedAt : "",
    scopes,
    brokenSources: readBrokenSources(body.brokenSources),
  };
}

function readScopes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((scope): scope is string => typeof scope === "string" && scope.length > 0);
}

function readBrokenSources(value: unknown): BrokenSource[] {
  if (!Array.isArray(value)) return [];
  const out: BrokenSource[] = [];
  for (const raw of value as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object") continue;
    const { reportId, reportName, dataSourceId, sourceName, reason, kind, saved } = raw;
    if (typeof reportId !== "string" || typeof dataSourceId !== "string" || !isBrokenReason(reason)) continue;
    out.push({
      reportId,
      dataSourceId,
      reportName: typeof reportName === "string" && reportName ? reportName : "Untitled report",
      sourceName: typeof sourceName === "string" && sourceName ? sourceName : kind === "bigquery" ? "BigQuery table" : "Google Sheet",
      reason,
      ...(kind === "bigquery" && { kind }),
      ...(saved === true && { saved }),
    });
  }
  return out;
}

function connectResultOf(body: unknown): ConnectResult {
  const b = (body ?? {}) as { accessToken?: unknown; expiresIn?: unknown; email?: unknown; scopes?: unknown; broke?: unknown };
  return {
    email: typeof b.email === "string" ? b.email : "",
    ...(typeof b.accessToken === "string" && b.accessToken && { accessToken: b.accessToken }),
    ...(typeof b.expiresIn === "number" && { expiresIn: b.expiresIn }),
    ...(Array.isArray(b.scopes) && { scopes: readScopes(b.scopes) }),
    ...(typeof b.broke === "number" && { broke: b.broke }),
  };
}

function updateKnownFromConnect(result: ConnectResult, purpose?: GoogleConnectPurpose): void {
  known = "connected";
  if (result.scopes) {
    knownDriveScope = result.scopes.includes(DRIVE_FILE_SCOPE);
  } else if (purpose === "bigquery") {
    knownDriveScope = knownDriveScope === true ? true : false;
  } else {
    knownDriveScope = true;
  }
}

let defaultConfirmReplace: ConfirmReplace | null = null;
export function setReplaceAccountConfirm(confirm: ConfirmReplace | null): void {
  defaultConfirmReplace = confirm;
}

export async function connectGoogle(
  deps: GoogleConnectionDeps,
  flow: ConnectFlow,
  confirmOrOptions: ConfirmReplace | null | ConnectGoogleOptions = defaultConfirmReplace,
): Promise<ConnectResult | null> {
  const { purpose, confirmReplace } =
    typeof confirmOrOptions === "function" || confirmOrOptions === null
      ? { purpose: undefined, confirmReplace: confirmOrOptions }
      : {
          purpose: confirmOrOptions.purpose,
          confirmReplace: confirmOrOptions.confirmReplace !== undefined ? confirmOrOptions.confirmReplace : defaultConfirmReplace,
        };
  // First, before any await: Google's window opens inside the click that asked for it.
  const code = await flow.getCode();
  if (!code) return null;
  try {
    const connected = connectResultOf(
      await call(deps, "/api/google/connect", {
        body: { code, flow: flow.kind, ...(purpose ? { purpose } : {}) },
      }),
    );
    updateKnownFromConnect(connected, purpose);
    return connected;
  } catch (error) {
    if (!(error instanceof GoogleConnectionError) || error.code !== "replace_account") throw error;
    const request: ReplaceAccountRequest = {
      email: typeof error.details.email === "string" ? error.details.email : "",
      previousEmail: typeof error.details.previousEmail === "string" ? error.details.previousEmail : "",
      breaks: typeof error.details.breaks === "number" ? error.details.breaks : 0,
    };
    if (!confirmReplace) {
      await discardGoogleReplacement(deps).catch(() => undefined);
      throw error;
    }
    return confirmReplace(request);
  }
}

export async function replaceGoogleAccount(deps: GoogleConnectionDeps): Promise<ConnectResult> {
  const replaced = connectResultOf(await call(deps, "/api/google/connect/replace", { body: {} }));
  updateKnownFromConnect(replaced);
  return replaced;
}

export async function discardGoogleReplacement(deps: GoogleConnectionDeps): Promise<void> {
  await call(deps, "/api/google/connect/pending", { method: "DELETE" });
}

export async function disconnectGoogle(deps: GoogleConnectionDeps): Promise<void> {
  await call(deps, "/api/google/connection", { method: "DELETE" });
  known = "needs-connect";
  knownDriveScope = false;
}

export async function serverPickerToken(deps: GoogleConnectionDeps): Promise<AccessToken> {
  let body: { accessToken?: unknown; expiresIn?: unknown };
  try {
    body = (await call(deps, "/api/google/picker-token", { body: {} })) as typeof body;
  } catch (error) {
    if (error instanceof GoogleConnectionError) {
      if (error.code === "missing_scope") knownDriveScope = false;
      else if (needsConnect(error)) {
        known = "needs-connect";
        knownDriveScope = false;
      }
    }
    throw error;
  }
  if (typeof body.accessToken !== "string") throw new GoogleConnectionError("The server sent no Google token. Try again.");
  known = "connected";
  knownDriveScope = true;
  return { accessToken: body.accessToken, expiresIn: typeof body.expiresIn === "number" ? body.expiresIn : 0 };
}

const needsConnect = (error: GoogleConnectionError) => error.code === "not_connected" || error.code === "reconnect" || error.code === "missing_scope";

export function pickerAccessToken(deps: GoogleConnectionDeps, flow: () => ConnectFlow | null): Promise<AccessToken | null> {
  // Known to need connecting or drive.file consent: sign in now, inside the click (no server round trip before Google's window opens).
  if (known === "needs-connect" || knownDriveScope === false) return connectForPicker(deps, flow);
  return serverPickerToken(deps).catch((error: unknown) => {
    if (!(error instanceof GoogleConnectionError) || !needsConnect(error)) throw error;
    return connectForPicker(deps, flow);
  });
}

function connectForPicker(deps: GoogleConnectionDeps, flow: () => ConnectFlow | null): Promise<AccessToken | null> {
  const connectFlow = flow();
  if (!connectFlow) return Promise.reject(new GoogleConnectionError("Google sign-in isn't set up on this server."));
  return connectGoogle(deps, connectFlow).then((connected) => {
    if (!connected) return null;
    if (!connected.accessToken) throw new GoogleConnectionError("The server sent no Google token. Try again.");
    return { accessToken: connected.accessToken, expiresIn: connected.expiresIn ?? 0 };
  });
}

type GisCodeResponse = { code?: string; error?: string };
type GisCodeClient = { requestCode(): void };
type GisOAuth2WithCode = {
  initCodeClient(config: {
    client_id: string;
    scope: string;
    ux_mode: "popup";
    include_granted_scopes?: boolean;
    callback: (response: GisCodeResponse) => void;
    error_callback?: (error: { type?: string }) => void;
  }): GisCodeClient;
};

const GIS_SRC = "https://accounts.google.com/gsi/client";

const gisReady = () => {
  const oauth2 = (window as unknown as { google?: { accounts?: { oauth2?: GisOAuth2WithCode } } }).google?.accounts?.oauth2;
  return oauth2?.initCodeClient ? oauth2 : null;
};

function loadGis(): Promise<GisOAuth2WithCode> {
  const loaded = gisReady();
  if (loaded) return Promise.resolve(loaded);
  return new Promise((resolve, reject) => {
    const done = () => {
      const oauth2 = gisReady();
      if (oauth2) resolve(oauth2);
      else reject(new GoogleConnectionError("Couldn't load Google sign-in. Check your connection and try again."));
    };
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${GIS_SRC}"]`);
    if (existing) {
      existing.addEventListener("load", done, { once: true });
      existing.addEventListener("error", done, { once: true });
      if (gisReady()) done();
      return;
    }
    const script = document.createElement("script");
    script.src = GIS_SRC;
    script.async = true;
    script.onload = done;
    script.onerror = done;
    document.head.appendChild(script);
  });
}

export function preloadGoogleSignIn(): void {
  if (typeof document === "undefined") return;
  void loadGis().catch(() => undefined);
}

// Requests include_granted_scopes so Google returns the full scope set on incremental consent and reconnects.
export function gisPopupFlow(clientId: string, options: GisPopupFlowOptions = {}): ConnectFlow {
  const scope = options.scope ?? CONNECT_SCOPE;
  const includeGrantedScopes = options.includeGrantedScopes ?? true;
  const requestCode = (oauth2: GisOAuth2WithCode) =>
    new Promise<string | null>((resolve, reject) => {
      const client = oauth2.initCodeClient({
        client_id: clientId,
        scope,
        ux_mode: "popup",
        ...(includeGrantedScopes && { include_granted_scopes: true }),
        callback: (response) => {
          if (response.code) resolve(response.code);
          else if (response.error === "access_denied") resolve(null);
          else reject(new GoogleConnectionError("Google sign-in didn't finish. Try connecting again."));
        },
        error_callback: (error) => {
          if (error.type === "popup_closed") resolve(null);
          else if (error.type === "popup_failed_to_open") reject(new GoogleConnectionError("Your browser blocked Google's sign-in window. Allow pop-ups for this site and try again."));
          else reject(new GoogleConnectionError("Google sign-in didn't finish. Try connecting again."));
        },
      });
      client.requestCode();
    });
  return {
    kind: "popup",
    getCode() {
      const loaded = gisReady();
      return loaded ? requestCode(loaded) : loadGis().then(requestCode);
    },
  };
}
