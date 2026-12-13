import type { FreshnessChoice } from "../data/refreshRules";
import { formatClockTime } from "./formatTime";

export const FRESHNESS_OPTIONS: readonly { seconds: FreshnessChoice; label: string }[] = [
  { seconds: 900, label: "15 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 14_400, label: "4 hours" },
  { seconds: 43_200, label: "12 hours" },
  { seconds: 86_400, label: "Daily" },
];

export type FreshnessState = {
  asOf: string | null;
  freshnessSeconds: number | null;
  refreshing: boolean;
  stopped?: boolean;
};

const MANUAL = "manual only: updates when someone uses Refresh now";
const NEXT_VIEW = "refreshes the next time someone views";

export function freshnessStatus(state: FreshnessState, now: Date = new Date(), locale?: string): string {
  const asOf = state.asOf ? new Date(state.asOf) : null;
  const last = asOf && !Number.isNaN(asOf.getTime()) ? `Last refreshed ${formatClockTime(asOf, now, locale)}` : "Not refreshed yet";
  if (state.refreshing && asOf) return `${last} · refreshing now`;
  if (state.stopped) return `${last} · not refreshing until the problem above is fixed`;
  if (state.freshnessSeconds === null) return `${last} · ${MANUAL}`;
  if (!asOf || Number.isNaN(asOf.getTime())) return `${last} · ${NEXT_VIEW}`;
  const next = new Date(asOf.getTime() + state.freshnessSeconds * 1000);
  if (next.getTime() <= now.getTime()) return `${last} · ${NEXT_VIEW}`;
  return `${last} · next after ${formatClockTime(next, now, locale)} when someone views`;
}
