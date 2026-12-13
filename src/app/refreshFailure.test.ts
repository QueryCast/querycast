import { describe, expect, it } from "vitest";
import { readBoundSources, readFailure } from "../persistence/boundSources";
import { failureNotice } from "./refreshFailure";
import { brokenReasonOf, useBoundSources } from "./sheetBindings";

const at = (time: string) => new Date(`2026-11-28T${time}:00`);
const iso = (time: string) => at(time).toISOString();
const own = { ownConnection: true };
const coEditor = { ownConnection: false, owner: "ada@example.com" };
const notice = (failure: Parameters<typeof failureNotice>[0], viewer = own, now = at("10:50")) => failureNotice(failure, viewer, now, "en-GB");

describe("refresh failure messages", () => {
  it("a temporary failure says when it failed and when the next view retries", () => {
    expect(notice({ kind: "temporary", failedAt: iso("10:42"), retryAfter: iso("10:57") })).toEqual({
      text: "Last refresh failed at 10:42, will retry on the next view after 10:57",
      area: "credentials",
      lasting: false,
    });
    expect(notice({ kind: "temporary", failedAt: iso("10:42"), retryAfter: iso("10:45") }).text).toBe("Last refresh failed at 10:42, will retry on the next view");
    expect(notice({ kind: "temporary", failedAt: iso("10:42"), retryAfter: null }).text).toBe("Last refresh failed at 10:42. Use Refresh now to try again.");
  });

  it("a dead connection: Reconnect for its owner, whom to ask for a co-editor", () => {
    for (const reason of ["invalid_grant", "undecryptable", "credential_broken", "not_connected"] as const) {
      expect(notice({ kind: "broken", reason, failedAt: iso("10:42") })).toEqual({ text: "Google connection expired", action: "reconnect", area: "credentials", lasting: true });
      const asked = notice({ kind: "broken", reason, failedAt: iso("10:42") }, coEditor);
      expect(asked.text).toBe("Google connection expired · Ask ada@example.com to reconnect");
      expect(asked.action).toBeUndefined();
    }
  });

  it("the sheet: Pick it again for the connection's owner; the configured cap", () => {
    expect(notice({ kind: "broken", reason: "not_found", failedAt: null })).toEqual({ text: "Can't read this tab any more", action: "pick-again", area: "tab", lasting: true });
    expect(notice({ kind: "broken", reason: "too_large", failedAt: null, limitMb: 50 }).text).toBe("Sheet is over 50 MB");
    expect(notice({ kind: "broken", reason: "too_large", failedAt: null, limitMb: 20 }).text).toBe("Sheet is over 20 MB");
    expect(notice({ kind: "broken", reason: "no_access", failedAt: null }).action).toBe("pick-again");
    expect(notice({ kind: "broken", reason: "not_found", failedAt: null }, coEditor)).toEqual({
      text: "Can't read this tab any more · Ask ada@example.com to pick it again",
      area: "tab",
      lasting: true,
    });
  });
});

describe("reading failures from the view response", () => {
  it("keeps well-formed failures and drops anything else", () => {
    expect(readFailure({ kind: "temporary", failedAt: iso("10:42"), retryAfter: iso("10:57") })).toEqual({ kind: "temporary", failedAt: iso("10:42"), retryAfter: iso("10:57") });
    expect(readFailure({ kind: "broken", reason: "too_large", failedAt: null, limitMb: 50 })).toEqual({ kind: "broken", reason: "too_large", failedAt: null, limitMb: 50 });
    for (const bad of [null, "broken", { kind: "broken", reason: "<script>" }, { kind: "temporary", failedAt: "soon" }, { kind: "other" }]) {
      expect(readFailure(bad)).toBeUndefined();
    }
    const bound = readBoundSources({ ds1: { snapshot: null, refreshing: false, freshnessSeconds: 3600, failure: { kind: "broken", reason: "not_found", failedAt: null } } });
    expect(bound.ds1!.failure).toEqual({ kind: "broken", reason: "not_found", failedAt: null });
  });

  it("maps refresh answers to the lasting failure they report", () => {
    expect(brokenReasonOf({ code: "broken", reason: "not_found" })).toBe("not_found");
    expect(brokenReasonOf({ code: "broken", reason: "nonsense" })).toBe("credential_broken");
    expect(brokenReasonOf({ code: "invalid_grant", reason: "invalid_grant" })).toBe("invalid_grant");
    expect(brokenReasonOf({ code: "too_large", reason: "too_large" })).toBe("too_large");
    for (const temporary of ["rate_limited", "unavailable", "no_capacity", "empty", "error"]) expect(brokenReasonOf({ code: temporary, reason: temporary })).toBeUndefined();
    expect(brokenReasonOf({ code: "cooldown" })).toBeUndefined();
    expect(brokenReasonOf(null)).toBeUndefined();
  });

  it("reconnecting clears connection failures on the user's own sources only; the banner resets with the report", () => {
    const store = useBoundSources.getState();
    store.reset({
      mine: { snapshot: null, refreshing: false, freshnessSeconds: 3600, failure: { kind: "broken", reason: "invalid_grant", failedAt: null } },
      tab: { snapshot: null, refreshing: false, freshnessSeconds: 3600, failure: { kind: "broken", reason: "not_found", failedAt: null } },
      theirs: { snapshot: null, refreshing: false, freshnessSeconds: 3600, canRebind: false, owner: "ada@example.com", failure: { kind: "broken", reason: "invalid_grant", failedAt: null } },
    });
    useBoundSources.getState().dismissBanner();
    useBoundSources.getState().clearReconnected();
    const { bound, bannerDismissed } = useBoundSources.getState();
    expect(bound.mine!.failure).toBeUndefined();
    expect(bound.tab!.failure).toMatchObject({ reason: "not_found" });
    expect(bound.theirs!.failure).toMatchObject({ reason: "invalid_grant" });
    expect(bannerDismissed).toBe(true);
    useBoundSources.getState().reset({});
    expect(useBoundSources.getState().bannerDismissed).toBe(false);
  });
});

describe("a replaced Google account", () => {
  it("asks the owner to pick the sheet again, and a co-editor whom to ask", () => {
    const failure = { kind: "broken", reason: "account_replaced", failedAt: null } as const;
    expect(notice(failure)).toEqual({ text: "The Google account that picked this sheet was replaced", action: "pick-again", area: "tab", lasting: true });
    expect(notice(failure, coEditor).text).toBe("The Google account that picked this sheet was replaced · Ask ada@example.com to pick it again");
    expect(readFailure(failure)).toEqual(failure);
    expect(brokenReasonOf({ code: "broken", reason: "account_replaced" })).toBe("account_replaced");
  });

  it("breaks the user's own sources in the open report, not co-editors', and a reconnect doesn't clear it", () => {
    useBoundSources.getState().reset({
      mine: { snapshot: null, refreshing: false, freshnessSeconds: 3600 },
      theirs: { snapshot: null, refreshing: false, freshnessSeconds: 3600, canRebind: false, owner: "ada@example.com" },
    });
    useBoundSources.getState().markAccountReplaced(iso("10:42"));
    useBoundSources.getState().clearReconnected();
    const { bound } = useBoundSources.getState();
    expect(bound.mine!.failure).toEqual({ kind: "broken", reason: "account_replaced", failedAt: iso("10:42") });
    expect(bound.theirs!.failure).toBeUndefined();
    useBoundSources.getState().reset({});
  });
});
