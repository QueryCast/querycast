import type { QueryResult } from "../../query/result";
import { listBuckets, toIsoDate } from "../../query/calendar";
import type { SparklineMeta } from "../../query/sparkline";
import { resolveColumnIndex } from "./options";

export const MIN_SPARKLINE_HEIGHT = 88;
export const MIN_SPARKLINE_WIDTH = 110;

export function canShowSparkline(width: number, height: number): boolean {
  return width >= MIN_SPARKLINE_WIDTH && height >= MIN_SPARKLINE_HEIGHT;
}

export type SparklinePoint = { x: number; y: number; date: string; value: number };

export type SparklineSeriesGeometry = {
  points: SparklinePoint[];
  linePath: string | null;
  areaPath: string | null;
};

export type SparklineGeometry = {
  current: SparklineSeriesGeometry;
  comparison: SparklineSeriesGeometry | null;
  width: number;
  height: number;
};

const PAD_X = 2;
const PAD_Y = 3;

const round = (n: number) => Math.round(n * 10) / 10;

type RawPoint = { date: string; value: number };

function extractPoints(result: QueryResult | undefined): RawPoint[] {
  if (!result || result.rows.length === 0) return [];
  const d0Col = resolveColumnIndex(result.columns, "d0", 0);
  const m0Col = resolveColumnIndex(result.columns, "m0", 1);
  const points: RawPoint[] = [];
  for (const row of result.rows) {
    const date = toIsoDate(row[d0Col]);
    const value = row[m0Col];
    if (date !== null && typeof value === "number" && Number.isFinite(value)) {
      points.push({ date, value });
    }
  }
  return points;
}

type IndexedPoint = RawPoint & { index: number };

function assignSlots(points: RawPoint[], buckets: string[]): IndexedPoint[] {
  if (points.length === 0) return [];
  if (buckets.length === 0) return points.map((p, index) => ({ ...p, index }));
  const byBucket = new Map(buckets.map((b, i) => [b, i]));
  const mapped: IndexedPoint[] = [];
  for (const p of points) {
    const index = byBucket.get(p.date);
    if (index === undefined) return points.map((pt, i) => ({ ...pt, index: i }));
    mapped.push({ ...p, index });
  }
  mapped.sort((a, b) => a.index - b.index);
  return mapped;
}

function toSeriesGeometry(
  indexed: IndexedPoint[],
  slotCount: number,
  minY: number,
  maxY: number,
  width: number,
  height: number,
  includeArea: boolean,
): SparklineSeriesGeometry {
  const plotW = Math.max(1, width - PAD_X * 2);
  const plotH = Math.max(1, height - PAD_Y * 2);
  const spanY = maxY - minY;
  const bottomY = round(height - PAD_Y);

  const points: SparklinePoint[] = indexed.map(({ index, date, value }) => {
    const x = slotCount <= 1 ? PAD_X + plotW / 2 : PAD_X + (index / (slotCount - 1)) * plotW;
    const y = spanY === 0 ? PAD_Y + plotH / 2 : PAD_Y + (1 - (value - minY) / spanY) * plotH;
    return { x: round(x), y: round(y), date, value };
  });

  if (points.length < 2) {
    return { points, linePath: null, areaPath: null };
  }

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`)
    .join(" ");
  const areaPath = includeArea
    ? `${linePath} L ${points[points.length - 1]!.x} ${bottomY} L ${points[0]!.x} ${bottomY} Z`
    : null;
  return { points, linePath, areaPath };
}

export function buildSparklineGeometry(params: {
  current?: QueryResult;
  comparison?: QueryResult;
  meta?: SparklineMeta;
  width: number;
  height: number;
}): SparklineGeometry | null {
  const { current, comparison, meta, width, height } = params;
  if (width <= 0 || height <= 0) return null;

  const rawCurrent = extractPoints(current);
  const rawComparison = extractPoints(comparison);
  if (rawCurrent.length === 0 && rawComparison.length === 0) return null;

  const currentBuckets = meta ? listBuckets(meta.current, meta.granularity, { weekStart: meta.weekStart }) : [];
  const previousBuckets = meta?.previous ? listBuckets(meta.previous, meta.granularity, { weekStart: meta.weekStart }) : [];

  const indexedCurrent = assignSlots(rawCurrent, currentBuckets);
  const indexedComparison = assignSlots(rawComparison, previousBuckets);

  const maxIndex = Math.max(
    currentBuckets.length - 1,
    previousBuckets.length - 1,
    ...indexedCurrent.map((p) => p.index),
    ...indexedComparison.map((p) => p.index),
    0,
  );
  const slotCount = maxIndex + 1;

  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of indexedCurrent) {
    if (p.value < minY) minY = p.value;
    if (p.value > maxY) maxY = p.value;
  }
  for (const p of indexedComparison) {
    if (p.value < minY) minY = p.value;
    if (p.value > maxY) maxY = p.value;
  }

  return {
    current: toSeriesGeometry(indexedCurrent, slotCount, minY, maxY, width, height, true),
    comparison: indexedComparison.length > 0
      ? toSeriesGeometry(indexedComparison, slotCount, minY, maxY, width, height, false)
      : null,
    width,
    height,
  };
}
