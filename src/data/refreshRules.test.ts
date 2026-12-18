import { describe, expect, it } from "vitest";
import {
  BROKEN_REASONS,
  CREDENTIAL_BROKEN_REASONS,
  isBrokenReason,
  isCredentialReason,
  isFreshnessChoice,
  isRefreshReason,
  reasonFix,
  reasonMessage,
  reasonNotice,
  reasonStatus,
  SHEET_BROKEN_REASONS,
} from "./refreshRules";

describe("the one refresh reason table", () => {
  it("knows which reasons stop a source and what fixes them", () => {
    expect([...CREDENTIAL_BROKEN_REASONS].sort()).toEqual(["credential_broken", "invalid_grant", "not_connected", "undecryptable"]);
    expect([...SHEET_BROKEN_REASONS].sort()).toEqual(["account_replaced", "no_access", "not_found", "too_large"]);
    for (const reason of CREDENTIAL_BROKEN_REASONS) expect(reasonFix(reason)).toBe("reconnect");
    for (const reason of ["no_access", "not_found", "account_replaced"] as const) expect(reasonFix(reason)).toBe("pick-again");
    expect(reasonFix("too_large")).toBe("pick-smaller-range");
    for (const temporary of ["rate_limited", "unavailable", "no_capacity", "storage_full", "empty", "rejected", "error"]) {
      expect(isRefreshReason(temporary)).toBe(true);
      expect(isBrokenReason(temporary)).toBe(false);
    }
    expect(BROKEN_REASONS).toHaveLength(8);
  });

  it("a replaced account is a lasting sheet reason with its own words, never 'connection expired'", () => {
    expect(isBrokenReason("account_replaced")).toBe(true);
    expect(isCredentialReason("account_replaced")).toBe(false);
    expect(reasonMessage("account_replaced")).toBe("The Google account that picked this sheet was replaced. Pick it again.");
    expect(reasonNotice("account_replaced")).toBe("The Google account that picked this sheet was replaced");
  });

  it("says the server's refresh cap, and answers each reason with its status", () => {
    expect(reasonMessage("too_large", { limitMb: 20 })).toBe("Sheet is over 20 MB, so it can't be refreshed. Pick a smaller range.");
    expect(reasonNotice("too_large", { limitMb: 20 })).toBe("Sheet is over 20 MB");
    expect(reasonMessage("invalid_grant")).toBe("Google connection expired. Reconnect Google.");
    expect(reasonStatus("not_found")).toBe(404);
    expect(reasonStatus("too_large")).toBe(413);
    expect(reasonStatus("rate_limited")).toBe(429);
  });

  it("refuses anything that is not a reason or a freshness choice", () => {
    for (const bad of ["", "reconnect", "constructor", "__proto__", null, 3]) {
      expect(isRefreshReason(bad)).toBe(false);
      expect(isBrokenReason(bad)).toBe(false);
    }
    expect(isFreshnessChoice(900)).toBe(true);
    expect(isFreshnessChoice(1000)).toBe(false);
    expect(isFreshnessChoice("900")).toBe(false);
  });
});
