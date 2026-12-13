import type { CSSProperties } from "react";
import type { Theme } from "../document/types";

export function themeVars(theme: Theme): CSSProperties {
  return {
    "--qc-bg": theme.background,
    "--qc-surface": theme.surface,
    "--qc-border": theme.border,
    "--qc-text": theme.text,
    "--qc-muted": theme.mutedText,
    "--qc-accent": theme.accent,
    "--qc-positive": theme.positive,
    "--qc-negative": theme.negative,
    "--qc-warning": theme.warning,
    "--qc-radius": `${theme.radius}px`,
    "--qc-font": theme.fontFamily,
  } as CSSProperties;
}
