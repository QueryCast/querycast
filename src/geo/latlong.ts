const NUMBER = String.raw`[+-]?\d+(?:\.\d+)?`;
const PAIR = String.raw`(${NUMBER})\s*[,; ]\s*(${NUMBER})`;
const LAT_LONG = new RegExp(String.raw`^(?:\(\s*${PAIR}\s*\)|${PAIR})$`);

export function parseLatLong(value: string): { lat: number; lon: number } | null {
  const m = LAT_LONG.exec(value.trim());
  if (!m) return null;
  const lat = Number(m[1] ?? m[3]);
  const lon = Number(m[2] ?? m[4]);
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null;
  return { lat, lon };
}
