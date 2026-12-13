// The x of a value is its category position (0, 1, 2…), so a trend over months treats months as evenly spaced.
// Scatter charts have real x values and use `trendOverPoints` instead.

import { DEFAULT_MOVING_AVERAGE_PERIOD } from "../../document/trendPeriod";
import type { TrendLine } from "../../document/types";

export type Point = [x: number, y: number];
export type Fit = { predict: (x: number) => number };

export function linearFit(points: readonly Point[]): Fit | null {
  const n = points.length;
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  for (const [x, y] of points) {
    sx += x;
    sy += y;
  }
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of points) {
    sxx += (x - mx) ** 2;
    sxy += (x - mx) * (y - my);
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  return { predict: (x) => intercept + slope * x };
}

// Fitted as a line through (x, ln y), so values of 0 or less have no logarithm and are left out.
export function exponentialFit(points: readonly Point[]): (Fit & { ignored: number }) | null {
  const positive = points.filter(([, y]) => y > 0);
  const line = linearFit(positive.map(([x, y]) => [x, Math.log(y)]));
  if (!line) return null;
  return { predict: (x) => Math.exp(line.predict(x)), ignored: points.length - positive.length };
}

export function polynomialFit(points: readonly Point[]): Fit | null {
  if (new Set(points.map(([x]) => x)).size < 3) return linearFit(points);
  // Centre x for numerical stability with large positions.
  const mx = points.reduce((s, [x]) => s + x, 0) / points.length;
  const s = [0, 0, 0, 0, 0];
  const t = [0, 0, 0];
  for (const [x0, y] of points) {
    const x = x0 - mx;
    let p = 1;
    for (let k = 0; k <= 4; k++) {
      s[k]! += p;
      if (k <= 2) t[k]! += p * y;
      p *= x;
    }
  }
  const coeffs = solve3(
    [
      [s[0]!, s[1]!, s[2]!],
      [s[1]!, s[2]!, s[3]!],
      [s[2]!, s[3]!, s[4]!],
    ],
    [t[0]!, t[1]!, t[2]!],
  );
  if (!coeffs) return linearFit(points);
  const [c0, c1, c2] = coeffs;
  return { predict: (x0) => c0 + c1 * (x0 - mx) + c2 * (x0 - mx) ** 2 };
}

function solve3(a: number[][], b: number[]): [number, number, number] | null {
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    if (Math.abs(m[pivot]![col]!) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = m[r]![col]! / m[col]![col]!;
      for (let c = col; c < 4; c++) m[r]![c]! -= f * m[col]![c]!;
    }
  }
  return [m[0]![3]! / m[0]![0]!, m[1]![3]! / m[1]![1]!, m[2]![3]! / m[2]![2]!];
}

// Within a window blanks are skipped, and the average is blank when fewer than half the window's positions have a value.
export function movingAverage(values: readonly (number | null)[], period: number): (number | null)[] {
  const p = Math.max(1, Math.floor(period));
  const need = Math.ceil(p / 2);
  return values.map((_, i) => {
    if (i < p - 1) return null;
    let sum = 0;
    let n = 0;
    for (let j = i - p + 1; j <= i; j++) {
      const v = values[j];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        sum += v;
        n++;
      }
    }
    return n >= need && n > 0 ? sum / n : null;
  });
}

// `at(x)` is the trend's value at an x it spans (for a point's tooltip), else null; for a moving average it is the
// last value drawn at that x.
export function trendOverPoints(points: readonly Point[], spec: TrendLine, samples = 40): { points: Point[]; ignored: number; at: (x: number) => number | null } {
  const valid = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  const sorted = [...valid].sort((a, b) => a[0] - b[0]);
  if (spec.kind === "movingAverage") {
    const period = Math.max(1, Math.floor(spec.period ?? DEFAULT_MOVING_AVERAGE_PERIOD));
    const out: Point[] = [];
    for (let i = period - 1; i < sorted.length; i++) {
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += sorted[j]![1];
      out.push([sorted[i]![0], sum / period]);
    }
    const byX = new Map(out);
    return { points: out, ignored: 0, at: (x) => byX.get(x) ?? null };
  }
  const used = spec.kind === "exponential" ? sorted.filter(([, y]) => y > 0) : sorted;
  const ignored = sorted.length - used.length;
  const fit = spec.kind === "exponential" ? exponentialFit(sorted) : spec.kind === "polynomial" ? polynomialFit(sorted) : linearFit(sorted);
  if (!fit || used.length === 0) return { points: [], ignored, at: () => null };
  const lo = used[0]![0];
  const hi = used.at(-1)![0];
  const at = (x: number) => {
    if (!(x >= lo && x <= hi)) return null;
    const y = fit.predict(x);
    return Number.isFinite(y) ? y : null;
  };
  const n = Math.max(2, Math.floor(samples));
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const x = i === n - 1 ? hi : lo + ((hi - lo) * i) / (n - 1);
    const y = at(x);
    if (y !== null) out.push([x, y]);
  }
  return { points: out, ignored, at };
}

// Blanks between the first and last value get the fitted value.
export function trendValues(values: readonly (number | null)[], spec: TrendLine): { values: (number | null)[]; ignored: number } {
  if (spec.kind === "movingAverage") return { values: movingAverage(values, spec.period ?? DEFAULT_MOVING_AVERAGE_PERIOD), ignored: 0 };
  const points: Point[] = [];
  values.forEach((v, i) => {
    if (v !== null && v !== undefined && Number.isFinite(v)) points.push([i, v]);
  });
  const blank = values.map(() => null);
  let fit: Fit | null;
  let ignored = 0;
  if (spec.kind === "exponential") {
    const exp = exponentialFit(points);
    fit = exp;
    ignored = exp?.ignored ?? points.filter(([, y]) => y <= 0).length;
  } else {
    fit = spec.kind === "polynomial" ? polynomialFit(points) : linearFit(points);
  }
  // An exponential trend only spans the values it was fitted on (it would explode across left-out zeros).
  const used = spec.kind === "exponential" ? points.filter(([, y]) => y > 0) : points;
  if (!fit || used.length === 0) return { values: blank, ignored };
  const first = used[0]![0];
  const last = used.at(-1)![0];
  return {
    values: values.map((_, i) => {
      if (i < first || i > last) return null;
      const y = fit.predict(i);
      return Number.isFinite(y) ? y : null;
    }),
    ignored,
  };
}
