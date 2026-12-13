import type { ColorRef, Theme } from "./types";

export const DECORATION_COLOR_TOKENS = ["surface", "background", "border", "text", "mutedText", "accent", "transparent"] as const;
export const SEMANTIC_COLOR_TOKENS = ["positive", "negative", "warning"] as const;
export const COLOR_TOKENS = [...DECORATION_COLOR_TOKENS, ...SEMANTIC_COLOR_TOKENS] as const;
export type ColorToken = (typeof COLOR_TOKENS)[number];
const themeTokens: ReadonlySet<string> = new Set(COLOR_TOKENS);

const PALETTE_REF = /^palette:(\d+)$/;
const HEX_REF = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export const paletteRef = (index: number): ColorRef => `palette:${index}`;

export function isColorRef(value: unknown): value is ColorRef {
  return typeof value === "string" && (themeTokens.has(value) || PALETTE_REF.test(value) || HEX_REF.test(value));
}

export const isCustomColor = (ref: ColorRef): boolean => HEX_REF.test(ref);

export function resolveColor(ref: ColorRef, theme: Theme): string {
  if (ref === "transparent") return ref;
  const token = COLOR_TOKENS.find((token) => token === ref);
  if (token && token !== "transparent") return theme[token];
  const slot = PALETTE_REF.exec(ref);
  const index = slot ? Number(slot[1]) : NaN;
  if (Number.isSafeInteger(index)) return theme.palette[index % theme.palette.length] ?? theme.text;
  return isCustomColor(ref) ? ref : theme.text;
}
