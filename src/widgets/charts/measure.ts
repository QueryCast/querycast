let cachedCtx: CanvasRenderingContext2D | null | undefined;
let lastFont = "";

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (cachedCtx !== undefined) return cachedCtx;
  if (typeof document === "undefined") {
    cachedCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    cachedCtx = canvas.getContext("2d");
  } catch {
    cachedCtx = null;
  }
  return cachedCtx;
}

// Canvas `measureText` uses proportional digits even when CSS sets `font-variant-numeric: tabular-nums`, so with
// `tabularNums` every digit is measured as "0".
export function measureTextWidth(
  text: string,
  font: string,
  fallbackFontSizePx: number,
  options?: { bold?: boolean; tabularNums?: boolean },
): number {
  if (text.length === 0) return 0;
  const ctx = getMeasureContext();
  if (ctx) {
    if (lastFont !== font) {
      ctx.font = font;
      lastFont = font;
    }
    const actual = ctx.measureText(text).width;
    if (options?.tabularNums && /\d/.test(text)) {
      const tabular = ctx.measureText(text.replace(/\d/g, "0")).width;
      return Math.max(actual, tabular);
    }
    return actual;
  }
  // Deterministic fallback for Node/Vitest (no DOM canvas).
  const factor = options?.bold ? 0.65 : 0.58;
  return text.length * fallbackFontSizePx * factor;
}
