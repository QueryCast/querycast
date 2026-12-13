import { describe, expect, it } from "vitest";
import { formatExactTime, formatLastEdited, formatRelativeTime } from "./formatTime";

describe("formatTime", () => {
  const now = new Date("2026-11-25T12:00:00.000Z");

  it("formats recent timestamps as relative phrases", () => {
    expect(formatRelativeTime("2026-11-25T11:59:40.000Z", now, "en-US")).toBe("just now");
    expect(formatRelativeTime("2026-11-25T12:00:05.000Z", now, "en-US")).toBe("just now");
    expect(formatRelativeTime("2026-11-25T11:59:00.000Z", now, "en-US")).toBe("1 minute ago");
    expect(formatRelativeTime("2026-11-25T11:48:00.000Z", now, "en-US")).toBe("12 minutes ago");
    expect(formatRelativeTime("2026-11-25T11:00:00.000Z", now, "en-US")).toBe("1 hour ago");
    expect(formatRelativeTime("2026-11-25T07:00:00.000Z", now, "en-US")).toBe("5 hours ago");
    expect(formatRelativeTime("2026-11-24T10:00:00.000Z", now, "en-US")).toBe("yesterday");
    expect(formatRelativeTime("2026-11-21T12:00:00.000Z", now, "en-US")).toBe("4 days ago");
  });

  it("formats older timestamps as short calendar dates, including the year when different", () => {
    expect(formatRelativeTime("2026-10-14T12:00:00.000Z", now, "en-US")).toBe("Oct 14");
    expect(formatRelativeTime("2025-10-14T12:00:00.000Z", now, "en-US")).toBe("Oct 14, 2025");
  });

  it("prefixes last-edited labels cleanly", () => {
    expect(formatLastEdited("2026-11-25T11:59:50.000Z", now, "en-US")).toBe("Edited just now");
    expect(formatLastEdited("2026-11-25T11:55:00.000Z", now, "en-US")).toBe("Edited 5 minutes ago");
    expect(formatLastEdited("2025-10-14T12:00:00.000Z", now, "en-US")).toBe("Edited Oct 14, 2025");
  });

  it("formats an exact local timestamp and falls back to the input when unparseable", () => {
    const exact = formatExactTime("2026-11-25T12:00:00.000Z", "en-US");
    expect(exact).toContain("2026");
    expect(formatExactTime("not-a-date", "en-US")).toBe("not-a-date");
    expect(formatRelativeTime("not-a-date", now, "en-US")).toBe("not-a-date");
  });
});
