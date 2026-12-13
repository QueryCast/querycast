import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BIGQUERY_CONNECT_SCOPE,
  BIGQUERY_READONLY_SCOPE,
  CONNECT_SCOPE,
  DRIVE_FILE_SCOPE,
  connectGoogle,
  disconnectGoogle,
  discardGoogleReplacement,
  forgetKnownConnection,
  gisPopupFlow,
  knownConnection,
  knownHasDriveScope,
  GoogleConnectionError,
  loadGoogleConnection,
  pickerAccessToken,
  replaceGoogleAccount,
  serverPickerToken,
  type ConnectFlow,
  type GoogleConnectionDeps,
} from "./googleConnection";
import type { BoundSources } from "../persistence/boundSources";
import { useBoundSources } from "./sheetBindings";

type Call = { url: string; init?: RequestInit };

function server(responses: Record<string, { status: number; body: unknown }>) {
  const calls: Call[] = [];
  const deps: GoogleConnectionDeps = {
    fetch: async (url, init) => {
      calls.push({ url, init });
      const res = responses[url];
      if (!res) return new Response("not found", { status: 404 });
      if (res.status === 204) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
    },
  };
  return { calls, deps };
}

const flow = (code: string | null, kind: ConnectFlow["kind"] = "popup"): ConnectFlow => ({ kind, getCode: async () => code });
const headersOf = (call: Call) => new Headers(call.init?.headers);

beforeEach(() => forgetKnownConnection());

describe("the Google connection in the browser", () => {
  it("reads whether this account is connected, including granted scopes", async () => {
    const { deps } = server({ "/api/google/connection": { status: 200, body: { connected: true, shared: true, email: "a@example.com", status: "active", connectedAt: "2026-11-28T00:00:00Z", scopes: [DRIVE_FILE_SCOPE, "openid"] } } });
    expect(await loadGoogleConnection(deps)).toEqual({
      connected: true,
      shared: true,
      email: "a@example.com",
      status: "active",
      connectedAt: "2026-11-28T00:00:00Z",
      scopes: [DRIVE_FILE_SCOPE, "openid"],
      brokenSources: [],
    });
  });

  it("reads the broken sources on this connection, dropping anything malformed", async () => {
    const broken = { reportId: "r1", reportName: "Sales", dataSourceId: "ds1", sourceName: "Orders", reason: "account_replaced" };
    const { deps } = server({
      "/api/google/connection": {
        status: 200,
        body: { connected: true, shared: false, email: "a@example.com", status: "active", connectedAt: "", brokenSources: [broken, { reportId: "r2", reason: "<b>" }, null] },
      },
    });
    expect(await loadGoogleConnection(deps)).toMatchObject({ brokenSources: [broken] });
  });

  describe("a different Google account", () => {
    const replaceAsked = { status: 409, body: { error: "That is a different Google account.", code: "replace_account", breaks: 3, email: "b@example.com", previousEmail: "a@example.com" } };

    it("asks before replacing, and confirming replaces it", async () => {
      const { deps, calls } = server({
        "/api/google/connect": replaceAsked,
        "/api/google/connect/replace": { status: 200, body: { accessToken: "ya29.b", expiresIn: 3000, email: "b@example.com", broke: 3 } },
      });
      const asked: unknown[] = [];
      const result = await connectGoogle(deps, flow("4/code"), async (request) => {
        asked.push(request);
        return replaceGoogleAccount(deps);
      });
      expect(asked).toEqual([{ email: "b@example.com", previousEmail: "a@example.com", breaks: 3 }]);
      expect(result).toEqual({ email: "b@example.com", accessToken: "ya29.b", expiresIn: 3000, broke: 3 });
      expect(calls.map((c) => [c.url, c.init?.method])).toEqual([
        ["/api/google/connect", "POST"],
        ["/api/google/connect/replace", "POST"],
      ]);
      expect(headersOf(calls[1]!).get("x-requested-with")).toBe("QueryCast");
    });

    it("cancelling discards the new sign-in and returns nothing", async () => {
      const { deps, calls } = server({ "/api/google/connect": replaceAsked, "/api/google/connect/pending": { status: 204, body: null } });
      const result = await connectGoogle(deps, flow("4/code"), async () => {
        await discardGoogleReplacement(deps);
        return null;
      });
      expect(result).toBeNull();
      expect(calls.map((c) => [c.url, c.init?.method])).toEqual([
        ["/api/google/connect", "POST"],
        ["/api/google/connect/pending", "DELETE"],
      ]);
    });

    it("with nowhere to ask, discards the new sign-in and says why", async () => {
      const { deps, calls } = server({ "/api/google/connect": replaceAsked, "/api/google/connect/pending": { status: 204, body: null } });
      const error = await connectGoogle(deps, flow("4/code"), null).catch((e: unknown) => e);
      expect((error as GoogleConnectionError).code).toBe("replace_account");
      expect(calls.at(-1)!.url).toBe("/api/google/connect/pending");
    });
  });

  it("sends the code from the sign-in flow to the server, as the app, and returns the connected account", async () => {
    const { deps, calls } = server({ "/api/google/connect": { status: 200, body: { accessToken: "ya29.x", expiresIn: 3599, email: "a@example.com" } } });
    const result = await connectGoogle(deps, flow("4/code"));
    expect(result).toEqual({ email: "a@example.com", accessToken: "ya29.x", expiresIn: 3599 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ code: "4/code", flow: "popup" });
    expect(headersOf(calls[0]!).get("x-requested-with")).toBe("QueryCast");
    expect(headersOf(calls[0]!).get("content-type")).toBe("application/json");
  });

  it("sends purpose: 'bigquery' and handles responses without accessToken for BigQuery incremental consent", async () => {
    const { deps, calls } = server({
      "/api/google/connect": {
        status: 200,
        body: { email: "a@example.com", scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"] },
      },
    });
    const result = await connectGoogle(deps, flow("4/bq-code"), { purpose: "bigquery" });
    expect(result).toEqual({
      email: "a@example.com",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"],
    });
    expect(result?.accessToken).toBeUndefined();
    expect(knownHasDriveScope()).toBe(false);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ code: "4/bq-code", flow: "popup", purpose: "bigquery" });
  });

  it("names the flow that produced the code, so the server repeats its redirect URI", async () => {
    const { deps, calls } = server({ "/api/google/connect": { status: 200, body: { accessToken: "t", expiresIn: 1, email: "" } } });
    await connectGoogle(deps, flow("4/code", "redirect"));
    expect(JSON.parse(String(calls[0]!.init?.body)).flow).toBe("redirect");
  });

  it("does nothing when the person closes the Google window", async () => {
    const { deps, calls } = server({});
    expect(await connectGoogle(deps, flow(null))).toBeNull();
    expect(calls).toEqual([]);
  });

  it("throws the server's explanation when it refuses", async () => {
    const { deps } = server({
      "/api/google/connect": { status: 409, body: { error: "Google didn't give QueryCast offline access.", code: "no_offline_access" } },
    });
    const error = await connectGoogle(deps, flow("4/code")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleConnectionError);
    expect((error as GoogleConnectionError).message).toBe("Google didn't give QueryCast offline access.");
    expect((error as GoogleConnectionError).code).toBe("no_offline_access");
  });

  it("gets later picker tokens from the server, and says when Google needs reconnecting", async () => {
    const ok = server({ "/api/google/picker-token": { status: 200, body: { accessToken: "ya29.y", expiresIn: 3599 } } });
    expect(await serverPickerToken(ok.deps)).toEqual({ accessToken: "ya29.y", expiresIn: 3599 });
    expect(headersOf(ok.calls[0]!).get("x-requested-with")).toBe("QueryCast");

    const expired = server({ "/api/google/picker-token": { status: 409, body: { error: "Google connection expired. Reconnect Google.", code: "reconnect" } } });
    const error = await serverPickerToken(expired.deps).catch((e: unknown) => e);
    expect((error as GoogleConnectionError).code).toBe("reconnect");
  });

  describe("the Picker's token", () => {
    const connectOk = { status: 200, body: { accessToken: "ya29.connected", expiresIn: 3599, email: "a@example.com" } };
    const counting = (code: string | null) => {
      const made = { count: 0 };
      return { made, flow: () => (made.count++, flow(code)) };
    };

    it("comes from the stored connection when there is one, without signing in", async () => {
      const { deps, calls } = server({ "/api/google/picker-token": { status: 200, body: { accessToken: "ya29.minted", expiresIn: 3599 } } });
      const sign = counting("4/code");
      expect(await pickerAccessToken(deps, sign.flow)).toEqual({ accessToken: "ya29.minted", expiresIn: 3599 });
      expect(calls.map((c) => c.url)).toEqual(["/api/google/picker-token"]);
      expect(sign.made.count).toBe(0);
    });

    for (const code of ["not_connected", "reconnect", "missing_scope"]) {
      it(`connects first when the server says ${code}, and uses the token connect returns`, async () => {
        const { deps, calls } = server({
          "/api/google/picker-token": { status: code === "missing_scope" ? 403 : 409, body: { error: "Connect Google first", code } },
          "/api/google/connect": connectOk,
        });
        expect(await pickerAccessToken(deps, () => flow("4/code"))).toEqual({ accessToken: "ya29.connected", expiresIn: 3599 });
        expect(calls.map((c) => c.url)).toEqual(["/api/google/picker-token", "/api/google/connect"]);
      });
    }

    it("is null when the person cancels connecting", async () => {
      const { deps, calls } = server({ "/api/google/picker-token": { status: 409, body: { error: "Connect Google first", code: "not_connected" } } });
      expect(await pickerAccessToken(deps, () => flow(null))).toBeNull();
      expect(calls.map((c) => c.url)).toEqual(["/api/google/picker-token"]);
    });

    it("opens Google's sign-in inside the click when the page already knows it isn't connected (review round 1, bug 7)", async () => {
      const { deps, calls } = server({
        "/api/google/connection": { status: 200, body: { connected: false, shared: true } },
        "/api/google/connect": connectOk,
      });
      await loadGoogleConnection(deps);
      expect(knownConnection()).toBe("needs-connect");
      calls.length = 0;
      let asked = 0;
      const sync: ConnectFlow = { kind: "popup", getCode: () => (asked++, Promise.resolve("4/code")) };
      const token = pickerAccessToken(deps, () => sync);
      expect(asked).toBe(1);
      expect(calls).toEqual([]);
      expect(await token).toEqual({ accessToken: "ya29.connected", expiresIn: 3599 });
      expect(calls.map((c) => c.url)).toEqual(["/api/google/connect"]);
      expect(knownConnection()).toBe("connected");
    });

    it("opens Google's sign-in synchronously inside the click when the active connection has BigQuery only (no drive.file)", async () => {
      const { deps, calls } = server({
        "/api/google/connection": {
          status: 200,
          body: {
            connected: true,
            shared: true,
            email: "a@example.com",
            status: "active",
            connectedAt: "2026-12-06T00:00:00Z",
            scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"],
          },
        },
        "/api/google/connect": {
          status: 200,
          body: {
            accessToken: "ya29.drive-only",
            expiresIn: 3599,
            email: "a@example.com",
            scopes: ["email", BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE, "openid"],
          },
        },
      });
      await loadGoogleConnection(deps);
      expect(knownConnection()).toBe("connected");
      expect(knownHasDriveScope()).toBe(false);
      calls.length = 0;

      let asked = 0;
      const sync: ConnectFlow = { kind: "popup", getCode: () => (asked++, Promise.resolve("4/code")) };
      const token = pickerAccessToken(deps, () => sync);
      expect(asked).toBe(1);
      expect(calls).toEqual([]);
      expect(await token).toEqual({ accessToken: "ya29.drive-only", expiresIn: 3599 });
      expect(calls.map((c) => c.url)).toEqual(["/api/google/connect"]);
      expect(knownHasDriveScope()).toBe(true);
    });

    it("learns from the server's answers: an expired connection connects at once next time", async () => {
      const { deps, calls } = server({
        "/api/google/picker-token": { status: 409, body: { error: "Google connection expired. Reconnect Google.", code: "reconnect" } },
        "/api/google/connect": { status: 500, body: { error: "Try again." } },
      });
      await expect(pickerAccessToken(deps, () => flow("4/code"))).rejects.toThrow("Try again.");
      expect(knownConnection()).toBe("needs-connect");
      calls.length = 0;
      await expect(pickerAccessToken(deps, () => flow("4/code"))).rejects.toThrow("Try again.");
      expect(calls.map((c) => c.url)).toEqual(["/api/google/connect"]);
    });

    it("a credential failure on the user's own source while the page is open makes the next pick sign in at once (review round 2)", async () => {
      const { deps, calls } = server({
        "/api/google/connection": { status: 200, body: { connected: true, shared: false, email: "ada@gmail.com", status: "active" } },
        "/api/google/connect": connectOk,
      });
      await loadGoogleConnection(deps);
      expect(knownConnection()).toBe("connected");
      useBoundSources.getState().reset({ ds1: { freshnessSeconds: 3600, refreshing: false, canRebind: true } } as unknown as BoundSources);
      useBoundSources.getState().update("ds1", { failure: { kind: "broken", reason: "invalid_grant", failedAt: "2026-11-28T10:00:00Z" } });
      expect(knownConnection()).toBe("needs-connect");
      calls.length = 0;
      let asked = 0;
      const token = pickerAccessToken(deps, () => ({ kind: "popup", getCode: () => (asked++, Promise.resolve("4/code")) }));
      expect(asked).toBe(1);
      expect(calls).toEqual([]);
      await token;
      useBoundSources.getState().reset(undefined);
    });

    it("a poll touching a source that still shows an old failure doesn't undo a reconnect made since (review round 3)", async () => {
      const failure = { kind: "broken", reason: "invalid_grant", failedAt: "2026-11-28T10:00:00Z" } as const;
      useBoundSources.getState().reset({ ds1: { freshnessSeconds: 3600, refreshing: false, canRebind: true, failure } } as unknown as BoundSources);
      const { deps } = server({ "/api/google/connection": { status: 200, body: { connected: true, shared: false, email: "ada@gmail.com", status: "active" } } });
      await loadGoogleConnection(deps); // reconnected elsewhere
      expect(knownConnection()).toBe("connected");
      useBoundSources.getState().update("ds1", { refreshing: true });
      useBoundSources.getState().update("ds1", { refreshing: false });
      expect(knownConnection()).toBe("connected");
      useBoundSources.getState().clearReconnected();
      expect(useBoundSources.getState().bound.ds1!.failure).toBeUndefined();
      useBoundSources.getState().reset(undefined);
    });

    it("a co-editor's source on someone else's broken connection says nothing about the user's own", async () => {
      const { deps } = server({ "/api/google/connection": { status: 200, body: { connected: true, shared: false, email: "grace@gmail.com", status: "active" } } });
      await loadGoogleConnection(deps);
      useBoundSources.getState().reset({ ds1: { freshnessSeconds: 3600, refreshing: false, canRebind: false, owner: "ada@example.com" } } as unknown as BoundSources);
      useBoundSources.getState().update("ds1", { failure: { kind: "broken", reason: "invalid_grant", failedAt: "2026-11-28T10:00:00Z" } });
      expect(knownConnection()).toBe("connected");
      useBoundSources.getState().reset(undefined);
    });

    it("passes on any other failure without signing in", async () => {
      const { deps } = server({ "/api/google/picker-token": { status: 503, body: { error: "Couldn't reach Google. Try again." } } });
      const sign = counting("4/code");
      await expect(pickerAccessToken(deps, sign.flow)).rejects.toThrow("Couldn't reach Google. Try again.");
      expect(sign.made.count).toBe(0);
    });
  });

  describe("disconnecting Google", () => {
    it("sends DELETE /api/google/connection with X-Requested-With, and handles 204", async () => {
      const calls: Call[] = [];
      const deps: GoogleConnectionDeps = {
        fetch: async (url, init) => {
          calls.push({ url, init });
          return new Response(null, { status: 204 });
        },
      };
      await disconnectGoogle(deps);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("/api/google/connection");
      expect(calls[0]!.init?.method).toBe("DELETE");
      expect(headersOf(calls[0]!).get("x-requested-with")).toBe("QueryCast");
    });

    it("throws GoogleConnectionError when disconnect fails", async () => {
      const { deps } = server({ "/api/google/connection": { status: 500, body: { error: "Internal server error" } } });
      await expect(disconnectGoogle(deps)).rejects.toThrow("Internal server error");
    });
  });
});

describe("Google Identity Services' code client (review round 1, bug 7)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("opens its window synchronously when it is already loaded, keeping Sheets scopes by default and supporting BigQuery incremental consent", async () => {
    const configs: Array<{ scope: string; include_granted_scopes?: boolean; callback: (r: { code?: string }) => void }> = [];
    let requested = 0;
    vi.stubGlobal("window", {
      google: {
        accounts: {
          oauth2: {
            initCodeClient: (cfg: { scope: string; include_granted_scopes?: boolean; callback: (r: { code?: string }) => void }) => {
              configs.push(cfg);
              return { requestCode: () => requested++ };
            },
          },
        },
      },
    });
    const sheetsCode = gisPopupFlow("client-id").getCode();
    expect(requested).toBe(1);
    expect(configs[0]!.scope).toBe(CONNECT_SCOPE);
    expect(configs[0]!.include_granted_scopes).toBe(true);
    configs[0]!.callback({ code: "4/code" });
    expect(await sheetsCode).toBe("4/code");

    const bqCode = gisPopupFlow("client-id", { scope: BIGQUERY_CONNECT_SCOPE, includeGrantedScopes: true }).getCode();
    expect(requested).toBe(2);
    expect(configs[1]!.scope).toBe(BIGQUERY_CONNECT_SCOPE);
    expect(configs[1]!.include_granted_scopes).toBe(true);
    configs[1]!.callback({ code: "4/bq-code" });
    expect(await bqCode).toBe("4/bq-code");
  });
});
