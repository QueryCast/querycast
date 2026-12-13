#!/usr/bin/env node
// Usage: node scripts/gen-csv.mjs <out.csv> [--rows 1000000] [--numbers en|de|plain] [--delimiter ,|;] [--end YYYY-MM-DD]
// Seeded per --end so repeated runs on the same day produce the same file.
import { createWriteStream } from "node:fs";
import { once } from "node:events";

const args = process.argv.slice(2);
const out = args.find((a, i) => !a.startsWith("--") && !(args[i - 1] ?? "").startsWith("--"));
function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}
if (!out) {
  console.error("usage: node scripts/gen-csv.mjs <out.csv> [--rows N] [--numbers en|de|plain] [--delimiter ,|;] [--end YYYY-MM-DD]");
  process.exit(1);
}
const rows = Number(flag("rows", "1000000"));
const numbers = flag("numbers", "en");
const delim = flag("delimiter", ",");
const end = flag("end", new Date(Date.now() - 86400000).toISOString().slice(0, 10));
if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new Error("--end must be YYYY-MM-DD");
if (!["en", "de", "plain"].includes(numbers)) throw new Error("--numbers must be en, de or plain");

let seed = 0x5eed1234;
function rand() {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

const geo = {
  EMEA: ["Germany", "France", "United Kingdom", "Spain", "Italy", "Netherlands", "Sweden", "Poland"],
  Americas: ["United States", "Canada", "Brazil", "Mexico", "Argentina", "Chile"],
  APAC: ["Japan", "Australia", "India", "Singapore", "South Korea", "New Zealand"],
};
const regions = Object.keys(geo);
const catalog = {
  Electronics: [["Wireless Earbuds", 59], ["Smart Watch", 199], ["Bluetooth Speaker", 79], ["Webcam HD", 49], ["USB-C Hub", 35]],
  Home: [["Espresso Machine", 249], ["Air Purifier", 139], ["Desk Lamp", 45], ["Robot Vacuum", 329], ["Throw Blanket", 39]],
  Outdoor: [["Trail Backpack", 119], ["Camping Tent", 289], ["Water Bottle", 25], ["Hiking Boots", 159]],
  Office: [["Ergonomic Chair", 399], ["Standing Desk", 549], ["Monitor Arm", 89], ["Notebook Set", 19]],
};
const categories = Object.keys(catalog);
const channels = ["Online", "Retail", "Wholesale", "Marketplace", "Partner"];

const days = 3 * 365;
const start = Date.parse(`${end}T00:00:00Z`) - (days - 1) * 86400000;
const pad = (n) => String(n).padStart(2, "0");

function fmtNumber(v) {
  const fixed = v.toFixed(2);
  if (numbers === "plain") return fixed;
  const [int, dec] = fixed.split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, numbers === "en" ? "," : ".");
  const s = `${grouped}${numbers === "en" ? "." : ","}${dec}`;
  return s.includes(delim) ? `"${s}"` : s;
}

const stream = createWriteStream(out);
stream.write(["date", "region", "country", "product", "category", "channel", "units", "revenue", "returned"].join(delim) + "\n");

let buf = [];
for (let i = 0; i < rows; i++) {
  const d = new Date(start + Math.floor(rand() * days) * 86400000);
  const region = pick(regions);
  const country = pick(geo[region]);
  const category = pick(categories);
  const [product, price] = pick(catalog[category]);
  const channel = pick(channels);
  const units = 1 + Math.floor(rand() ** 2 * 20);
  const discount = 1 - rand() * 0.25;
  const revenue = units * price * discount;
  const returned = rand() < 0.06;
  buf.push(
    [
      `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`,
      region,
      country,
      product,
      category,
      channel,
      units,
      fmtNumber(revenue),
      returned,
    ].join(delim),
  );
  if (buf.length >= 20000) {
    if (!stream.write(buf.join("\n") + "\n")) await once(stream, "drain");
    buf = [];
  }
}
if (buf.length) stream.write(buf.join("\n") + "\n");
stream.end();
await once(stream, "finish");
console.error(`wrote ${rows.toLocaleString()} rows to ${out}`);
