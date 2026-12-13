import type { DecorationWidget, LineContent, ShapeContent, TextContent, WidgetLayout } from "./types";

export const DEFAULT_TEXT: TextContent = { blocks: [{ type: "paragraph", runs: [] }] };
export const DEFAULT_SHAPE: ShapeContent = { form: "rectangle", fill: "surface", border: "border", borderWidth: 1, radius: 8 };
export const DEFAULT_LINE: LineContent = { form: "line", color: "border", width: 2 };

export const textOf = (w: DecorationWidget): TextContent => w.text ?? DEFAULT_TEXT;
export const shapeOf = (w: DecorationWidget): ShapeContent => w.shape ?? DEFAULT_SHAPE;
export const lineOf = (w: DecorationWidget): LineContent => w.line ?? DEFAULT_LINE;

// Shapes and lines are hidden below the wide breakpoint; text and images reflow.
export const isBackgroundKind = (kind: DecorationWidget["kind"]): boolean => kind === "shape" || kind === "line";

/** Add-menu presets. Ids must not collide with `WidgetType` (the menu lists both, and "line" is the line chart). */
export type DecorationPreset = "text" | "rectangle" | "ellipse" | "straightLine" | "arrow" | "divider";
export const DECORATION_PRESETS: readonly DecorationPreset[] = ["text", "rectangle", "ellipse", "straightLine", "arrow", "divider"];

export const PRESET_META: Record<DecorationPreset, { label: string; hint: string; group: "Text" | "Shapes" | "Lines"; size: { w: number; h: number } }> = {
  text: { label: "Text", hint: "Heading, paragraph or notes", group: "Text", size: { w: 20, h: 5 } },
  rectangle: { label: "Rectangle", hint: "Panel or background", group: "Shapes", size: { w: 16, h: 9 } },
  ellipse: { label: "Ellipse", hint: "Circle or oval", group: "Shapes", size: { w: 12, h: 9 } },
  straightLine: { label: "Line", hint: "Straight line", group: "Lines", size: { w: 16, h: 2 } },
  arrow: { label: "Arrow", hint: "Point at something", group: "Lines", size: { w: 16, h: 2 } },
  divider: { label: "Divider", hint: "Full-width section break", group: "Lines", size: { w: 48, h: 2 } },
};

export function decorationFromPreset(preset: DecorationPreset, id: string, layout: WidgetLayout): DecorationWidget {
  switch (preset) {
    case "text":
      return { id, kind: "text", layout, text: { blocks: [{ type: "paragraph", runs: [] }] } };
    case "rectangle":
      return { id, kind: "shape", layout, shape: { ...DEFAULT_SHAPE } };
    case "ellipse":
      return { id, kind: "shape", layout, shape: { ...DEFAULT_SHAPE, form: "ellipse" } };
    case "straightLine":
      return { id, kind: "line", layout, line: { ...DEFAULT_LINE } };
    case "arrow":
      return { id, kind: "line", layout, line: { ...DEFAULT_LINE, form: "arrow", color: "text" } };
    case "divider":
      return { id, kind: "line", layout, line: { form: "line", color: "border", width: 1 } };
  }
}
