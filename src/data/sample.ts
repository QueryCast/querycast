/** ISO dates and plain numbers so type inference is unambiguous. */
export const SAMPLE_ROWS = 50_000;
export const SAMPLE_FILE_NAME = "sales-sample.csv";
export const SAMPLE_HEADER = ["date", "region", "country", "product", "category", "channel", "units", "revenue", "returned"];

const GEO: Record<string, string[]> = {
  EMEA: ["Germany", "France", "United Kingdom", "Spain", "Italy", "Netherlands", "Sweden", "Poland"],
  Americas: ["United States", "Canada", "Brazil", "Mexico", "Argentina", "Chile"],
  APAC: ["Japan", "Australia", "India", "Singapore", "South Korea", "New Zealand"],
};
const CATALOG: Record<string, [string, number][]> = {
  Electronics: [["Wireless Earbuds", 59], ["Smart Watch", 199], ["Bluetooth Speaker", 79], ["Webcam HD", 49], ["USB-C Hub", 35]],
  Home: [["Espresso Machine", 249], ["Air Purifier", 139], ["Desk Lamp", 45], ["Robot Vacuum", 329], ["Throw Blanket", 39]],
  Outdoor: [["Trail Backpack", 119], ["Camping Tent", 289], ["Water Bottle", 25], ["Hiking Boots", 159]],
  Office: [["Ergonomic Chair", 399], ["Standing Desk", 549], ["Monitor Arm", 89], ["Notebook Set", 19]],
};
const CHANNELS = ["Online", "Retail", "Wholesale", "Marketplace", "Partner"];

function rng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The sample covers three years ending yesterday, so "This month" and "Last 30 days" land on data like a live source. */
const SAMPLE_DAYS = 3 * 365;

function yesterdayUtc(): string {
  return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
}

export function generateSampleCsv(rows = SAMPLE_ROWS, seed = 0x5eed1234, end = yesterdayUtc()): string {
  const rand = rng(seed);
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!;
  const regions = Object.keys(GEO);
  const categories = Object.keys(CATALOG);
  const days = SAMPLE_DAYS;
  const start = Date.parse(`${end}T00:00:00Z`) - (days - 1) * 86_400_000;

  const lines: string[] = [SAMPLE_HEADER.join(",")];
  for (let i = 0; i < rows; i++) {
    const d = new Date(start + Math.floor(rand() * days) * 86_400_000);
    const region = pick(regions);
    const country = pick(GEO[region]!);
    const category = pick(categories);
    const [product, price] = pick(CATALOG[category]!);
    const channel = pick(CHANNELS);
    const units = 1 + Math.floor(rand() ** 2 * 20);
    const growth = 1 + (d.getTime() - start) / (days * 86_400_000) * 0.4;
    const season = 1 + 0.15 * Math.sin(((d.getUTCMonth() + 1) / 12) * Math.PI * 2);
    const revenue = units * price * (1 - rand() * 0.25) * growth * season;
    const returned = rand() < 0.06;
    lines.push(
      [
        `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
        region,
        country,
        product,
        category,
        channel,
        units,
        revenue.toFixed(2),
        returned,
      ].join(","),
    );
  }
  return lines.join("\n") + "\n";
}

export function sampleFile(rows = SAMPLE_ROWS): File {
  return new File([generateSampleCsv(rows)], SAMPLE_FILE_NAME, { type: "text/csv" });
}
