import { describe, expect, it } from "vitest";
import { createFakeSheetsApi } from "../test/fakeSheetsApi";
import { GoogleAuthError } from "./googleDrive";
import { fetchSheetCsv, parseSheetUrl, SheetError, type SheetRef } from "./sheets";

type Reply = { status?: number; type?: string; body?: string } | "network";

function fakeFetch(replies: (url: URL) => Reply) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const impl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const reply = replies(url);
    if (reply === "network") throw new TypeError("Failed to fetch");
    const { status = 200, type = "text/csv; charset=utf-8", body = "" } = reply;
    return new Response(body, { status, headers: { "content-type": type } });
  };
  return { impl, calls };
}

const SHARED: SheetRef = { id: "1AbC_dEf-123", published: false };
const PUBLISHED: SheetRef = { id: "2PACX-1vQabc_def", published: true };
const PRIVATE: SheetRef = { id: "1Priv_Sheet-999", published: false, private: true };

describe("parseSheetUrl", () => {
  it("reads the sheet id and tab from an edit URL", () => {
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/1AbC_dEf-123/edit#gid=456")).toEqual({
      id: "1AbC_dEf-123",
      published: false,
      gid: "456",
    });
  });

  it("reads the range from the fragment too", () => {
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/1AbC_dEf-123/edit?gid=0#gid=7&range=A1:C20")).toEqual({
      id: "1AbC_dEf-123",
      published: false,
      gid: "7",
      range: "A1:C20",
    });
  });

  it("recognises a publish-to-web URL by its 2PACX id", () => {
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/e/2PACX-1vQabc_def/pubhtml?gid=9&single=true")).toEqual({
      id: "2PACX-1vQabc_def",
      published: true,
      gid: "9",
    });
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/e/2PACX-1vQabc_def/pub?output=csv")).toEqual({
      id: "2PACX-1vQabc_def",
      published: true,
    });
  });

  it("trims whitespace and accepts account-scoped paths", () => {
    expect(parseSheetUrl("  https://docs.google.com/spreadsheets/u/1/d/1AbC_dEf-123/edit  ")).toEqual({
      id: "1AbC_dEf-123",
      published: false,
    });
  });

  it.each(["", "not a url", "https://example.com/spreadsheets/d/1AbC/edit", "https://docs.google.com/document/d/1AbC/edit"])(
    "rejects %j",
    (input) => {
      expect(() => parseSheetUrl(input)).toThrow(SheetError);
    },
  );
});

describe("fetchSheetCsv", () => {
  it("fetches a published sheet from its pub endpoint without credentials or custom headers", async () => {
    const { impl, calls } = fakeFetch(() => ({ body: "a,b\n1,2\n" }));
    const csv = await fetchSheetCsv({ ...PUBLISHED, gid: "9", range: "A1:B2" }, impl);
    expect(csv).toBe("a,b\n1,2\n");
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url.origin + url.pathname).toBe("https://docs.google.com/spreadsheets/d/e/2PACX-1vQabc_def/pub");
    expect(Object.fromEntries(url.searchParams)).toEqual({ output: "csv", gid: "9", single: "true", range: "A1:B2" });
    expect(init).toMatchObject({ credentials: "omit", cache: "no-store" });
    expect(init?.headers).toBeUndefined();
  });

  it("percent-encodes the sheet id so a hostile id cannot add path segments or a query", async () => {
    const { impl, calls } = fakeFetch(() => ({ body: "a\n1\n" }));
    await fetchSheetCsv({ id: "x/../../y?z=1#q", published: false }, impl);
    const { url } = calls[0]!;
    expect(url.pathname).toBe("/spreadsheets/d/x%2F..%2F..%2Fy%3Fz%3D1%23q/export");
    expect(url.hash).toBe("");
    expect(Object.fromEntries(url.searchParams)).toEqual({ format: "csv" });
  });

  it("does not invent a gid for a published sheet", async () => {
    const { impl, calls } = fakeFetch(() => ({ body: "a\n1\n" }));
    await fetchSheetCsv(PUBLISHED, impl);
    expect(calls[0]!.url.searchParams.has("gid")).toBe(false);
  });

  it("uses the plain export endpoint for a shared sheet", async () => {
    const { impl, calls } = fakeFetch(() => ({ body: "a,b\n1,2\n" }));
    await fetchSheetCsv({ ...SHARED, gid: "5" }, impl);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/spreadsheets/d/1AbC_dEf-123/export");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ format: "csv", gid: "5" });
  });

  it("falls back to the visualization endpoint, then to the published endpoint, on a blocked request", async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.pathname.endsWith("/pub")) return { body: "a,b\n1,2\n" };
      return "network";
    });
    expect(await fetchSheetCsv(SHARED, impl)).toBe("a,b\n1,2\n");
    expect(calls.map((c) => c.url.pathname.split("/").pop())).toEqual(["export", "tq", "pub"]);
  });

  it("strips the empty trailing columns the visualization endpoint adds", async () => {
    const { impl } = fakeFetch((url) =>
      url.pathname.endsWith("/tq") ? { body: '"name","qty","",""\n"a, b","1","",""\n"c","","",""\n' } : "network",
    );
    expect(await fetchSheetCsv(SHARED, impl)).toBe("name,qty\n\"a, b\",1\nc,\n");
  });

  it("rejects a JSON error served as 200 by the visualization endpoint", async () => {
    const { impl } = fakeFetch((url) =>
      url.pathname.endsWith("/tq") ? { body: '{"version":"0.6","status":"error","errors":[{"reason":"invalid_query"}]}' } : "network",
    );
    await expect(fetchSheetCsv(SHARED, impl)).rejects.toThrow(SheetError);
  });

  it("explains a missing sheet", async () => {
    const { impl, calls } = fakeFetch(() => ({ status: 404, type: "text/html" }));
    await expect(fetchSheetCsv(SHARED, impl)).rejects.toThrow(/not found|deleted/i);
    expect(calls).toHaveLength(1);
  });

  it("explains a bad tab or range", async () => {
    const { impl } = fakeFetch(() => ({ status: 400, type: "text/html" }));
    await expect(fetchSheetCsv({ ...SHARED, gid: "99" }, impl)).rejects.toThrow(/tab|range/i);
  });

  it("tells the user how to share the sheet when every endpoint is blocked", async () => {
    const { impl } = fakeFetch(() => "network");
    const error = await fetchSheetCsv(SHARED, impl).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SheetError);
    expect((error as SheetError).message).toMatch(/anyone with the link/i);
    expect((error as SheetError).message).toMatch(/publish to the web/i);
  });

  it("rejects an HTML page served as 200 (e.g. a sign-in page)", async () => {
    const { impl } = fakeFetch(() => ({ type: "text/html", body: "<html></html>" }));
    await expect(fetchSheetCsv(PUBLISHED, impl)).rejects.toThrow(SheetError);
  });

  it("reads a private sheet's tab through the Sheets API with a Bearer token", async () => {
    const google = createFakeSheetsApi({ [PRIVATE.id]: { tabs: [{ sheetId: 9, title: "Data", values: [["region", "revenue"], ["EMEA", "100"]] }] } });
    const csv = await fetchSheetCsv({ ...PRIVATE, gid: "9" }, { fetchImpl: google.fetch, accessToken: "ya29.test-token" });
    expect(csv).toBe("region,revenue\nEMEA,100\n");
    expect(google.calls.map((c) => c.url.origin)).toEqual(["https://sheets.googleapis.com", "https://sheets.googleapis.com"]);
    expect(google.calls.every((c) => c.auth === "Bearer ya29.test-token")).toBe(true);
  });

  it("requires sign-in when fetching a private sheet without a token or on 401", async () => {
    const missing = await fetchSheetCsv(PRIVATE).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(GoogleAuthError);
    expect((missing as GoogleAuthError).code).toBe("sign-in-required");

    const google = createFakeSheetsApi({ [PRIVATE.id]: { tabs: [] } });
    google.validTokens.add("fresh");
    const expired = await fetchSheetCsv(PRIVATE, { fetchImpl: google.fetch, accessToken: "expired" }).catch((e: unknown) => e);
    expect(expired).toBeInstanceOf(GoogleAuthError);
    expect((expired as GoogleAuthError).code).toBe("sign-in-required");
  });
});
