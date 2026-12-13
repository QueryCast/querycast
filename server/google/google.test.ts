import { describe, expect, it } from "vitest";
import { createFakeSheetsApi } from "../../src/test/fakeSheetsApi";
import {
  BIGQUERY_READONLY_SCOPE,
  createGoogleApi,
  DRIVE_FILE_SCOPE,
  formatScopes,
  GoogleError,
  hasScope,
  mergeScopes,
  parseScopes,
  readIdToken,
} from "./google";

// The real Google client's values fetch, against the in-memory Sheets API (src/test/fakeSheetsApi.ts), which answers as
// Google does: an unknown sheet id in a data filter is a 400, a missing file a 404.
function sheets() {
  const google = createFakeSheetsApi({
    "1Sales": {
      tabs: [
        { sheetId: 0, title: "Summary", values: [["x"]] },
        { sheetId: 42, title: "Orders", values: [["region", "rev"], ["EMEA", 10], ["APAC", 20]] },
      ],
    },
  });
  const api = createGoogleApi({ clientId: "client", clientSecret: "secret" }, (url, init) => google.fetch(url, init));
  return { google, api };
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof GoogleError ? error.kind : error),
  );

describe("the Google client's values fetch", () => {
  it("reads a tab's grid range by sheet id, as formatted text", async () => {
    const { api, google } = sheets();
    const values = await api.fetchValues("ya29.token", "1Sales", { sheetId: 42, startRowIndex: 0, endRowIndex: 2 });
    expect(values).toEqual([["region", "rev"], ["EMEA", "10"]]);
    expect(google.calls.map((c) => c.auth)).toEqual(["Bearer ya29.token"]);
  });

  it("says not_found when the tab was deleted, so the author can pick it again", async () => {
    const { api, google } = sheets();
    google.files["1Sales"]!.tabs = google.files["1Sales"]!.tabs.filter((tab) => tab.sheetId !== 42);
    expect(await failure(api.fetchValues("ya29.token", "1Sales", { sheetId: 42 }))).toBe("not_found");
  });

  it("says not_found when the file is gone", async () => {
    const { api, google } = sheets();
    delete google.files["1Sales"];
    expect(await failure(api.fetchValues("ya29.token", "1Sales", { sheetId: 42 }))).toBe("not_found");
  });

  it("keeps any other refusal of a tab that still exists as rejected", async () => {
    const { google } = sheets();
    // Google refuses the values request (say, a range past the grid's limits); the tab list still has the tab.
    const api = createGoogleApi({ clientId: "client", clientSecret: "secret" }, (url, init) =>
      init.method === "POST"
        ? Promise.resolve(Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 }))
        : google.fetch(url, init),
    );
    expect(await failure(api.fetchValues("ya29.token", "1Sales", { sheetId: 42 }))).toBe("rejected");
  });

  it("keeps a chart sheet with that id as not_found: it has no cells to read", async () => {
    const { api, google } = sheets();
    google.files["1Sales"]!.tabs.push({ sheetId: 7, title: "Chart", values: [], kind: "OBJECT" });
    expect(await failure(api.fetchValues("ya29.token", "1Sales", { sheetId: 7 }))).toBe("not_found");
  });
});

// The values fetch of the real Google client, over a fake `fetch`: the refresh cap (QUERYCAST_MAX_REFRESH_MB) is checked
// while the answer streams in, before any of it is parsed.

const values = { valueRanges: [{ valueRange: { values: [["region", "amount"], ["EMEA", 10], ["APAC"]] } }] };

/** An answer streamed in small chunks, with no Content-Length (as a chunked response arrives). */
function streamed(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, (offset += 16)));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

const api = (respond: () => Response) => createGoogleApi({ clientId: "id", clientSecret: "secret" }, async () => respond());

describe("fetchValues", () => {
  it("returns the rows as text when the answer fits", async () => {
    const rows = await api(() => streamed(JSON.stringify(values))).fetchValues("ya29.t", "file", { sheetId: 0 }, { maxBytes: 10_000 });
    expect(rows).toEqual([["region", "amount"], ["EMEA", "10"], ["APAC"]]);
  });

  it("refuses an answer that runs over the cap while streaming", async () => {
    const big = JSON.stringify({ valueRanges: [{ valueRange: { values: Array.from({ length: 500 }, (_, i) => [`row-${i}`, String(i)]) } }] });
    const error = await api(() => streamed(big))
      .fetchValues("ya29.t", "file", { sheetId: 0 }, { maxBytes: 1000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleError);
    expect((error as GoogleError).kind).toBe("too_large");
  });

  it("refuses an answer whose declared length is over the cap without reading it", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const error = await api(() => new Response(body, { status: 200, headers: { "content-length": String(50 * 1024 * 1024) } }))
      .fetchValues("ya29.t", "file", { sheetId: 0 }, { maxBytes: 1024 * 1024 })
      .catch((e: unknown) => e);
    expect((error as GoogleError).kind).toBe("too_large");
    expect(pulled).toBeLessThanOrEqual(1);
  });
});

describe("OAuth scope helpers and ID token parsing", () => {
  it("parses, formats, merges, and checks scopes canonically", () => {
    expect(parseScopes("openid  https://www.googleapis.com/auth/drive.file openid")).toEqual([DRIVE_FILE_SCOPE, "openid"]);
    expect(parseScopes(["openid", BIGQUERY_READONLY_SCOPE, "email openid"])).toEqual([
      "email",
      BIGQUERY_READONLY_SCOPE,
      "openid",
    ]);
    expect(formatScopes(["openid", DRIVE_FILE_SCOPE])).toBe(`${DRIVE_FILE_SCOPE} openid`);
    expect(mergeScopes(`${DRIVE_FILE_SCOPE} openid`, ["openid", "email", BIGQUERY_READONLY_SCOPE])).toEqual([
      "email",
      BIGQUERY_READONLY_SCOPE,
      DRIVE_FILE_SCOPE,
      "openid",
    ]);
    expect(hasScope(`${DRIVE_FILE_SCOPE} openid`, DRIVE_FILE_SCOPE)).toBe(true);
    expect(hasScope(`${DRIVE_FILE_SCOPE} openid`, BIGQUERY_READONLY_SCOPE)).toBe(false);
    expect(parseScopes(null)).toEqual([]);
  });

  it("reads optional email claims from Google ID tokens", () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const token = `${b64({ alg: "RS256" })}.${b64({
      iss: "https://accounts.google.com",
      aud: "client-id",
      sub: "g-1",
      exp: 9999999999,
      email: "ada@example.com",
      email_verified: true,
    })}.sig`;
    expect(readIdToken(token)).toEqual({
      iss: "https://accounts.google.com",
      aud: "client-id",
      sub: "g-1",
      exp: 9999999999,
      email: "ada@example.com",
      email_verified: true,
    });
  });

  it("distinguishes HTTP 401 (unauthorized) from HTTP 403 (no_access) and passes optional scope on refresh", async () => {
    const seenBodies: URLSearchParams[] = [];
    const client = createGoogleApi({ clientId: "cid", clientSecret: "csec" }, async (url, init) => {
      if (url.includes("/token")) {
        seenBodies.push(new URLSearchParams(String(init.body)));
        return Response.json({ access_token: "ya29.fresh", expires_in: 3600 });
      }
      if (url.includes("file-401")) return Response.json({ error: { code: 401 } }, { status: 401 });
      return Response.json({ error: { code: 403 } }, { status: 403 });
    });

    await client.refreshAccessToken("1//rt");
    await client.refreshAccessToken("1//rt", DRIVE_FILE_SCOPE);
    expect(seenBodies[0]!.get("scope")).toBeNull();
    expect(seenBodies[1]!.get("scope")).toBe(DRIVE_FILE_SCOPE);

    expect(await failure(client.fetchValues("ya29.bad", "file-401", { sheetId: 0 }))).toBe("unauthorized");
    expect(await failure(client.fetchValues("ya29.ok", "file-403", { sheetId: 0 }))).toBe("no_access");
  });
});
