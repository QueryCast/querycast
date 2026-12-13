#!/usr/bin/env node
// Usage: node scripts/gen-sample-orders.mjs
// Writes src/data/sampleOrders.csv: two years of a fictional shop's orders for the sample report. Deterministic,
// so a rerun only changes the file when this script changes. When it creates a sample report, the app shifts the dates by whole
// weeks so they end in the past week.
import { writeFile } from "node:fs/promises";

const OUT = "src/data/sampleOrders.csv";
const END = "2026-11-29";
const DAYS = 2 * 364;

let seed = 0x0a11ce5;
function rand() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function weighted(entries) {
  let r = rand() * entries.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, w] of entries) {
    r -= w;
    if (r < 0) return value;
  }
  return entries.at(-1)[0];
}

const REGIONS = [
  ["North America", 46, [["United States", 78], ["Canada", 16], ["Mexico", 6]]],
  ["Europe", 34, [["United Kingdom", 30], ["Germany", 26], ["France", 16], ["Netherlands", 11], ["Sweden", 9], ["Spain", 8]]],
  ["Asia Pacific", 20, [["Australia", 46], ["Japan", 28], ["New Zealand", 14], ["Singapore", 12]]],
];

// [product, price, weight]; `peak` is the month (1-12) each category sells best in.
const CATEGORIES = {
  Kitchen: { weight: 32, peak: 12, products: [["Pour-over Kettle", 64, 5], ["Cast Iron Skillet", 48, 6], ["Chef's Knife", 89, 4], ["Ceramic Mug Set", 32, 8], ["Spice Rack", 27, 4]] },
  Home: { weight: 28, peak: 11, products: [["Linen Throw", 79, 5], ["Table Lamp", 115, 3], ["Scented Candle", 22, 10], ["Wool Rug", 249, 2], ["Wall Planter", 38, 4]] },
  Outdoor: { weight: 24, peak: 6, products: [["Camp Chair", 69, 5], ["Insulated Bottle", 29, 9], ["Daypack", 95, 4], ["Hammock", 84, 3], ["Lantern", 42, 5]] },
  Stationery: { weight: 16, peak: 9, products: [["Dot Grid Notebook", 18, 10], ["Fountain Pen", 56, 3], ["Desk Organizer", 34, 4], ["Planner", 26, 6]] },
};

const DAY_MS = 86_400_000;
const endMs = Date.parse(`${END}T00:00:00Z`);
const startMs = endMs - (DAYS - 1) * DAY_MS;

function seasonal(month, peak, strength) {
  return 1 + strength * Math.cos(((month - peak) / 12) * 2 * Math.PI);
}

function poisson(mean) {
  let n = 0;
  let p = Math.exp(-mean);
  let s = p;
  const u = rand();
  while (u > s) {
    n += 1;
    p *= mean / n;
    s += p;
  }
  return n;
}

const lines = ["order_date,region,country,category,product,channel,units,revenue"];
for (let day = 0; day < DAYS; day++) {
  const date = new Date(startMs + day * DAY_MS);
  const iso = date.toISOString().slice(0, 10);
  const month = date.getUTCMonth() + 1;
  const progress = day / DAYS;
  const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
  const holiday = month === 11 && date.getUTCDate() >= 24;
  const mean = 4 * (1 + 0.35 * progress) * seasonal(month, 12, 0.25) * (weekend ? 1.2 : 1) * (holiday ? 2.2 : 1);
  const orders = poisson(mean);
  for (let i = 0; i < orders; i++) {
    const [region, , countries] = weighted(REGIONS.map((r) => [r, r[1]]));
    const country = weighted(countries);
    const category = weighted(Object.entries(CATEGORIES).map(([name, c]) => [name, c.weight * seasonal(month, c.peak, 0.35)]));
    const [product, price] = weighted(CATEGORIES[category].products.map((p) => [p, p[2]]));
    const channel = weighted([["Online store", 52], ["Marketplace", 18 + 22 * progress], ["Retail store", 30 - 8 * progress]]);
    const units = weighted([[1, 60], [2, 24], [3, 10], [4, 4], [6, 2]]);
    const discount = holiday ? 0.2 : rand() < 0.12 ? 0.1 : 0;
    const revenue = units * price * (1 - discount);
    lines.push([iso, region, country, category, product, channel, units, revenue.toFixed(2)].join(","));
  }
}

await writeFile(OUT, lines.join("\n") + "\n");
console.log(`${OUT}: ${lines.length - 1} orders, ${(lines.join("\n").length / 1024).toFixed(0)} KB`);
