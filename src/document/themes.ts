import type { Theme } from "./types";

const SANS_STACK =
  '"Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

export const themes: Theme[] = [
  {
    id: "clean",
    name: "Clean",
    background: "#f5f7fa",
    surface: "#ffffff",
    border: "#e2e8f0",
    text: "#0f172a",
    mutedText: "#5f6f85",
    accent: "#2563eb",
    positive: "#15803d",
    negative: "#b91c1c",
    warning: "#b45309",
    palette: [
      "#2563eb",
      "#0d9488",
      "#ea580c",
      "#7c3aed",
      "#db2777",
      "#ca8a04",
      "#0284c7",
      "#16a34a",
      "#dc2626",
      "#475569",
    ],
    fontFamily: SANS_STACK,
    radius: 10,
  },
  {
    id: "midnight",
    name: "Midnight",
    background: "#0d1117",
    surface: "#161b26",
    border: "#283244",
    text: "#f1f5f9",
    mutedText: "#94a3b8",
    accent: "#60a5fa",
    positive: "#4ade80",
    negative: "#f87171",
    warning: "#fbbf24",
    palette: [
      "#60a5fa",
      "#2dd4bf",
      "#fb923c",
      "#a78bfa",
      "#f472b6",
      "#facc15",
      "#38bdf8",
      "#4ade80",
      "#f87171",
      "#cbd5e1",
    ],
    fontFamily: SANS_STACK,
    radius: 10,
  },
  {
    id: "paper",
    name: "Paper",
    background: "#f6f2eb",
    surface: "#fffdf9",
    border: "#e4ddd2",
    text: "#1f1c18",
    mutedText: "#6f685f",
    accent: "#b45309",
    positive: "#166534",
    negative: "#b91c1c",
    warning: "#92400e",
    palette: [
      "#b45309",
      "#1d4ed8",
      "#15803d",
      "#9f1239",
      "#6d28d9",
      "#0f766e",
      "#c2410c",
      "#a16207",
      "#0369a1",
      "#57534e",
    ],
    fontFamily: '"Plus Jakarta Sans", "Inter", system-ui, -apple-system, sans-serif',
    radius: 6,
  },
  {
    id: "ocean",
    name: "Ocean",
    background: "#edf5f9",
    surface: "#ffffff",
    border: "#cfe0ea",
    text: "#0c2334",
    mutedText: "#4b6b82",
    accent: "#0284c7",
    positive: "#047857",
    negative: "#be123c",
    warning: "#b45309",
    palette: [
      "#0284c7",
      "#0d9488",
      "#f97316",
      "#6366f1",
      "#ec4899",
      "#eab308",
      "#0891b2",
      "#22c55e",
      "#e11d48",
      "#334155",
    ],
    fontFamily: SANS_STACK,
    radius: 12,
  },
  {
    id: "contrast",
    name: "Contrast",
    background: "#f2f2f2",
    surface: "#ffffff",
    border: "#1f2937",
    text: "#000000",
    mutedText: "#374151",
    accent: "#0055aa",
    positive: "#006644",
    negative: "#b30000",
    warning: "#7c4400",
    // Okabe-Ito & Tol inspired high-contrast, colorblind-safe palette
    palette: [
      "#0072b2",
      "#d55e00",
      "#009e73",
      "#cc79a7",
      "#e69f00",
      "#56b4e9",
      "#882255",
      "#332288",
      "#111827",
    ],
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    radius: 4,
  },
  {
    id: "querycast",
    name: "QueryCast",
    background: "#f5f7fa",
    surface: "#ffffff",
    border: "#e0e5ed",
    text: "#151c2a",
    mutedText: "#596579",
    accent: "#4f39f6",
    positive: "#137447",
    negative: "#bd253c",
    warning: "#994c06",
    palette: ["#4f39f6", "#00877f", "#e45141", "#ad7100", "#1377b8", "#b3347b", "#596579", "#137447"],
    fontFamily: SANS_STACK,
    radius: 10,
  },
];

export const defaultTheme: Theme = themes[0]!;

export function themeById(id: string): Theme {
  return themes.find((t) => t.id === id) ?? defaultTheme;
}

function isDarkHex(hex: string): boolean {
  const clean = hex.trim().replace(/^#/, "");
  let r: number;
  let g: number;
  let b: number;
  if (clean.length === 3) {
    r = Number.parseInt(clean[0]! + clean[0]!, 16);
    g = Number.parseInt(clean[1]! + clean[1]!, 16);
    b = Number.parseInt(clean[2]! + clean[2]!, 16);
  } else if (clean.length === 6) {
    r = Number.parseInt(clean.slice(0, 2), 16);
    g = Number.parseInt(clean.slice(2, 4), 16);
    b = Number.parseInt(clean.slice(4, 6), 16);
  } else {
    return false;
  }
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  return lum < 0.35;
}

// Fallback semantic colours for reports saved before positive/negative/warning existed.
export function defaultSemanticColors(
  theme: Pick<Theme, "id" | "surface">,
): Pick<Theme, "positive" | "negative" | "warning"> {
  const dark = isDarkHex(theme.surface);
  const builtIn = themes.find((t) => t.id === theme.id);
  const source =
    builtIn && isDarkHex(builtIn.surface) === dark
      ? builtIn
      : dark
        ? themeById("midnight")
        : defaultTheme;
  return {
    positive: source.positive,
    negative: source.negative,
    warning: source.warning,
  };
}
