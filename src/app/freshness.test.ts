import { describe, expect, it } from "vitest";
import { FRESHNESS_OPTIONS, freshnessStatus } from "./freshness";

const at = (time: string) => new Date(`2026-11-28T${time}:00`);
const iso = (time: string) => at(time).toISOString();
const status = (state: Parameters<typeof freshnessStatus>[0], now = at("10:50")) => freshnessStatus(state, now, "en-GB");

describe("data freshness status line", () => {
  it("offers 15 min, 1 hour, 4 h, 12 h and daily", () => {
    expect(FRESHNESS_OPTIONS.map((o) => [o.seconds, o.label])).toEqual([
      [900, "15 minutes"],
      [3600, "1 hour"],
      [14_400, "4 hours"],
      [43_200, "12 hours"],
      [86_400, "Daily"],
    ]);
  });

  it("says when it was refreshed and when the next view refreshes it", () => {
    expect(status({ asOf: iso("10:42"), freshnessSeconds: 3600, refreshing: false })).toBe("Last refreshed 10:42 · next after 11:42 when someone views");
  });

  it("names the day when the next refresh is not today", () => {
    expect(status({ asOf: iso("10:42"), freshnessSeconds: 86_400, refreshing: false })).toBe("Last refreshed 10:42 · next after 29 Nov, 10:42 when someone views");
    expect(status({ asOf: new Date("2026-11-20T09:05:00").toISOString(), freshnessSeconds: 900, refreshing: false })).toMatch(/^Last refreshed 20 Nov, 09:05 · /);
  });

  it("stopped by a lasting failure: it says so instead of promising a refresh", () => {
    expect(status({ asOf: iso("10:42"), freshnessSeconds: 3600, refreshing: false, stopped: true })).toBe(
      "Last refreshed 10:42 · not refreshing until the problem above is fixed",
    );
  });

  it("past its freshness: the next view refreshes it", () => {
    expect(status({ asOf: iso("08:00"), freshnessSeconds: 3600, refreshing: false })).toBe("Last refreshed 08:00 · refreshes the next time someone views");
  });

  it("manual only", () => {
    expect(status({ asOf: iso("10:42"), freshnessSeconds: null, refreshing: false })).toBe("Last refreshed 10:42 · manual only: updates when someone uses Refresh now");
  });

  it("a refresh running, or none yet", () => {
    expect(status({ asOf: iso("08:00"), freshnessSeconds: 3600, refreshing: true })).toBe("Last refreshed 08:00 · refreshing now");
    expect(status({ asOf: null, freshnessSeconds: 3600, refreshing: false })).toBe("Not refreshed yet · refreshes the next time someone views");
    expect(status({ asOf: null, freshnessSeconds: null, refreshing: false })).toBe("Not refreshed yet · manual only: updates when someone uses Refresh now");
  });
});
