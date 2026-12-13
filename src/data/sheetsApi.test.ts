import { beforeEach, describe, expect, it } from "vitest";
import { createFakeSheetsApi, type FakeSheetsApi } from "../test/fakeSheetsApi";
import { GoogleAuthError, SheetError } from "./sheetErrors";
import { fetchSheetTable, listSheetTabs } from "./sheetsApi";

const FILE = "1Quarterly_Sales-xyz";
let google: FakeSheetsApi;

beforeEach(() => {
  google = createFakeSheetsApi({
    [FILE]: {
      tabs: [
        { sheetId: 0, title: "Summary", values: [["total"], ["30"]] },
        { sheetId: 1834, title: "Orders", values: [["region", "revenue", "ordered"], ["EMEA", "1,000.50", "28/11/2026"], ["APAC", "20"]] },
        { sheetId: 77, title: "Chart", values: [], kind: "OBJECT" },
        { sheetId: 92, title: "Archive", values: [["a"], ["1"]], hidden: true },
      ],
    },
  });
});

describe("listSheetTabs", () => {
  it("lists the file's data tabs in order with their ids", async () => {
    const tabs = await listSheetTabs(FILE, "tok", google.fetch);
    expect(tabs).toEqual([
      { sheetId: 0, title: "Summary" },
      { sheetId: 1834, title: "Orders" },
      { sheetId: 92, title: "Archive", hidden: true },
    ]);
    expect(google.calls[0]!.auth).toBe("Bearer tok");
  });
});

describe("fetchSheetTable", () => {
  it("reads the picked tab and range as all-text columns", async () => {
    const { tab, table } = await fetchSheetTable({ id: FILE, gid: "1834", range: "A1:B3" }, "tok", google.fetch);
    expect(tab).toEqual({ sheetId: 1834, title: "Orders" });
    expect(table).toEqual({ columns: ["region", "revenue"], rows: [["EMEA", "1,000.50"], ["APAC", "20"]] });
  });

  it("addresses the tab by sheet id and grid indices, never by its title", async () => {
    await fetchSheetTable({ id: FILE, gid: "1834", range: "B2:C" }, "tok", google.fetch);
    const valuesCall = google.calls.find((c) => c.method === "POST")!;
    expect(valuesCall.url.pathname).toBe(`/v4/spreadsheets/${FILE}/values:batchGetByDataFilter`);
    expect(valuesCall.body).toMatchObject({
      dataFilters: [{ gridRange: { sheetId: 1834, startRowIndex: 1, startColumnIndex: 1, endColumnIndex: 3 } }],
      majorDimension: "ROWS",
      valueRenderOption: "FORMATTED_VALUE",
    });
    for (const call of google.calls) expect(`${call.url.href} ${JSON.stringify(call.body ?? "")}`).not.toContain("Orders");
  });

  it("keeps reading the same tab after it is renamed and moved in Google", async () => {
    const file = google.files[FILE]!;
    const orders = file.tabs.splice(1, 1)[0]!;
    file.tabs.push({ ...orders, title: "Orders (old)" });
    const { tab, table } = await fetchSheetTable({ id: FILE, gid: "1834" }, "tok", google.fetch);
    expect(tab.title).toBe("Orders (old)");
    expect(table.columns).toEqual(["region", "revenue", "ordered"]);
    expect(table.rows[1]).toEqual(["APAC", "20", null]);
  });

  it("a source saved before tabs could be picked (no tab id) reads the first tab", async () => {
    const { tab, table } = await fetchSheetTable({ id: FILE }, "tok", google.fetch);
    expect(tab).toEqual({ sheetId: 0, title: "Summary" });
    expect(table).toEqual({ columns: ["total"], rows: [["30"]] });
  });

  it("an empty tab is a table with no columns", async () => {
    google.files[FILE]!.tabs[0]!.values = [];
    expect((await fetchSheetTable({ id: FILE, gid: "0" }, "tok", google.fetch)).table).toEqual({ columns: [], rows: [] });
  });
});

describe("errors use the existing sheet messages", () => {
  const fail = (ref: { id: string; gid?: string; range?: string }, token = "tok") =>
    fetchSheetTable(ref, token, google.fetch).then(
      () => {
        throw new Error("expected the fetch to fail");
      },
      (e: unknown) => e as SheetError,
    );

  it("a deleted tab, or a range past the tab, is 'could not find that tab or range'", async () => {
    google.files[FILE]!.tabs.splice(1, 1);
    const deleted = await fail({ id: FILE, gid: "1834" });
    expect(deleted).toBeInstanceOf(SheetError);
    expect(deleted.message).toBe("Google could not find that tab or range. Check the link points at an existing tab and a valid range.");

    google.fail = { status: 400 };
    expect((await fail({ id: FILE, gid: "0", range: "A1:ZZZ99" })).message).toMatch(/could not find that tab or range/);
  });

  it("a range that names its tab is refused before anything is fetched", async () => {
    const err = await fail({ id: FILE, gid: "1834", range: "Orders!A1:B2" });
    expect(err).toBeInstanceOf(SheetError);
    expect(err.message).toMatch(/A1:F500/);
    expect(google.calls).toHaveLength(0);
  });

  it("an expired token asks to sign in again", async () => {
    google.validTokens.add("fresh");
    const err = await fail({ id: FILE }, "stale");
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect((err as GoogleAuthError).code).toBe("sign-in-required");
    expect(err.message).toBe("Your Google sign-in has expired. Sign in again to refresh this sheet.");
  });

  it("a file this sign-in cannot see (403 or 404) goes through the single-file grant", async () => {
    for (const status of [403, 404]) {
      google.fail = { status };
      const err = await fail({ id: FILE });
      expect(err).toBeInstanceOf(GoogleAuthError);
      expect((err as GoogleAuthError).code).toBe("grant-required");
    }
    google.fail = null;
    expect(((await fail({ id: "1Unknown" })) as GoogleAuthError).code).toBe("grant-required");
  });

  it("explains a disabled Sheets API and rate limits; other failures are a plain sheet error", async () => {
    google.fail = { status: 403, reason: "SERVICE_DISABLED" };
    expect((await fail({ id: FILE })).message).toMatch(/Sheets API is not enabled/);
    google.fail = { status: 429 };
    expect((await fail({ id: FILE })).message).toMatch(/limiting requests/);
    google.fail = { status: 500 };
    const err = await fail({ id: FILE });
    expect(err).toBeInstanceOf(SheetError);
    expect(err).not.toBeInstanceOf(GoogleAuthError);
    google.fail = "network";
    expect((await fail({ id: FILE })).message).toBe("Could not reach Google to fetch this sheet.");
  });

  it("refuses a file id that is not a Google id without fetching", async () => {
    expect(await fail({ id: "../../etc" })).toBeInstanceOf(SheetError);
    expect(google.calls).toHaveLength(0);
  });
});
