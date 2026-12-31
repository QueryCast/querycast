import { describe, expect, it } from "vitest";
import { bigQueryFailureText } from "./live";

describe("bigQueryFailureText", () => {
  const at = "2026-12-06T01:00:00.000Z";
  it("says what broke in BigQuery's terms, and who fixes it", () => {
    expect(bigQueryFailureText({ kind: "broken", reason: "not_found", failedAt: at }, { ownConnection: true })).toBe(
      "This BigQuery table or view can't be found any more. Reconnect it to run queries.",
    );
    expect(bigQueryFailureText({ kind: "broken", reason: "credential_broken", failedAt: at }, { ownConnection: true })).toBe(
      "Google connection expired. Reconnect it to run queries.",
    );
    expect(
      bigQueryFailureText({ kind: "broken", reason: "account_replaced", failedAt: at }, { ownConnection: false, owner: "grace@example.com" }),
    ).toBe("The Google account that connected this table was replaced · Ask grace@example.com to reconnect it");
    expect(bigQueryFailureText({ kind: "broken", reason: "not_editor", failedAt: at }, { ownConnection: false, owner: "grace@example.com" })).toBe(
      "The Google account that connected this table can't edit this report any more. Reconnect it with your own Google account to run queries.",
    );
  });
});
