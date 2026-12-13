export const MIN_MOVING_AVERAGE_PERIOD = 2;
export const MAX_MOVING_AVERAGE_PERIOD = 365;
export const DEFAULT_MOVING_AVERAGE_PERIOD = 7;

export const MOVING_AVERAGE_PERIOD_RULE = `a whole number from ${MIN_MOVING_AVERAGE_PERIOD} to ${MAX_MOVING_AVERAGE_PERIOD}`;

export function isMovingAveragePeriod(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_MOVING_AVERAGE_PERIOD && n <= MAX_MOVING_AVERAGE_PERIOD;
}

export function parseMovingAveragePeriod(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return isMovingAveragePeriod(n) ? n : null;
}
