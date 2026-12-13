import type { Theme } from "../../document/types";

type Rgb = { r: number; g: number; b: number };

export function parseHex(hex: string): Rgb | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return { r, g, b };
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return { r, g, b };
  }
  return null;
}

export function withAlpha(color: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const rgb = parseHex(color);
  if (!rgb) return color;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${clamped})`;
}

const channel = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");

// Linear in sRGB, as ECharts' visual maps interpolate.
export function mixColor(from: string, to: string, t: number, otherwise?: string): string {
  const a = parseHex(from);
  const b = parseHex(to);
  if (!a || !b) return otherwise ?? (t < 0.5 ? from : to);
  const mix = (p: number, q: number) => channel(p + (q - p) * t);
  return `#${mix(a.r, b.r)}${mix(a.g, b.g)}${mix(a.b, b.b)}`;
}

export function contrastRatio(a: string, b: string): number | null {
  if (!parseHex(a) || !parseHex(b)) return null;
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export function readableTextOn(background: string, candidates: readonly [string, string] = ["#000", "#fff"]): string {
  const [first, second] = candidates;
  return (contrastRatio(first, background) ?? 0) >= (contrastRatio(second, background) ?? 0) ? first : second;
}

export function relativeLuminance(color: string): number {
  const rgb = parseHex(color);
  if (!rgb) return 1;
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

export function isDarkColor(color: string): boolean {
  return relativeLuminance(color) < 0.35;
}

export function gridLineColor(theme: Theme): string {
  const surfaceDark = isDarkColor(theme.surface);
  const borderDark = isDarkColor(theme.border);
  if (!surfaceDark && borderDark) {
    // High-contrast theme (dark border on light surface): soften gridlines so data stays dominant.
    return withAlpha(theme.border, 0.16);
  }
  return withAlpha(theme.border, surfaceDark ? 0.6 : 0.75);
}

export function resolvePalette(theme: Theme, colorOverride?: string): string[] {
  const base = theme.palette.length > 0 ? theme.palette : [theme.accent];
  if (!colorOverride) return base;
  const trimmed = colorOverride.trim();
  if (!trimmed) return base;

  if (/^-?\d+$/.test(trimmed)) {
    const offset = ((Number.parseInt(trimmed, 10) % base.length) + base.length) % base.length;
    return [...base.slice(offset), ...base.slice(0, offset)];
  }

  return [trimmed, ...base.filter((c) => c.toLowerCase() !== trimmed.toLowerCase())];
}

export function isCssColorOverride(colorOverride?: string): boolean {
  if (!colorOverride) return false;
  const trimmed = colorOverride.trim();
  return trimmed.length > 0 && !/^-?\d+$/.test(trimmed);
}
