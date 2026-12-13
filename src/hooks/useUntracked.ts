import { reportSession } from "../app/library";
import { todayIso } from "../query/calendar";

// React Compiler caches what render reads as if it only changed with props, state or hook results. These values change
// without a React update, so each hook opts out and reads them afresh on every render.

export function useToday(timeZone: string): string {
  "use no memo";
  return todayIso(undefined, timeZone);
}

export function useNow(): number {
  "use no memo";
  return Date.now();
}

export function useActiveReportId(): string | null {
  "use no memo";
  return reportSession.activeId();
}
