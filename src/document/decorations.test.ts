import { describe, expect, it } from "vitest";
import { COLOR_TOKENS, isColorRef, resolveColor } from "./colors";
import { decorationFromPreset, DECORATION_PRESETS, textOf } from "./decorations";
import { themes } from "./themes";
import { CHART_TYPES, CONTROL_TYPES_LIST } from "../widgets/meta";

const [clean, midnight] = [themes[0]!, themes[1]!];

describe("colour refs", () => {
  it("accepts theme tokens, palette slots and custom hex; rejects anything else", () => {
    for (const t of COLOR_TOKENS) expect(isColorRef(t)).toBe(true);
    for (const ok of ["palette:0", "palette:12", "#fff", "#A1b2C3"]) expect(isColorRef(ok)).toBe(true);
    for (const bad of ["", "red", "palette:", "palette:-1", "#ffff", "#ggg", "rgb(0,0,0)", 3, null]) expect(isColorRef(bad)).toBe(false);
  });

  it("resolves tokens against the theme, so a theme switch recolours", () => {
    expect(resolveColor("surface", clean)).toBe(clean.surface);
    expect(resolveColor("surface", midnight)).toBe(midnight.surface);
    expect(resolveColor("mutedText", clean)).toBe(clean.mutedText);
    expect(resolveColor("accent", midnight)).toBe(midnight.accent);
    expect(resolveColor("palette:2", clean)).toBe(clean.palette[2]);
    expect(resolveColor("palette:2", midnight)).toBe(midnight.palette[2]);
    expect(resolveColor("palette:13", clean)).toBe(clean.palette[13 % clean.palette.length]);
  });

  it("keeps transparent and custom colours independent of the theme", () => {
    expect(resolveColor("transparent", clean)).toBe("transparent");
    expect(resolveColor("#123456", clean)).toBe("#123456");
    expect(resolveColor("#123456", midnight)).toBe("#123456");
  });
});

describe("presets", () => {
  it("builds the Add-menu decorations", () => {
    const layout = { x: 0, y: 0, w: 4, h: 2 };
    const made = Object.fromEntries(DECORATION_PRESETS.map((p) => [p, decorationFromPreset(p, p, layout)]));
    expect(made.text).toMatchObject({ kind: "text", text: { blocks: [{ type: "paragraph", runs: expect.any(Array) }] } });
    expect(made.rectangle).toMatchObject({ kind: "shape", shape: { form: "rectangle" } });
    expect(made.ellipse).toMatchObject({ kind: "shape", shape: { form: "ellipse" } });
    expect(made.straightLine).toMatchObject({ kind: "line", line: { form: "line" } });
    expect(made.arrow).toMatchObject({ kind: "line", line: { form: "arrow" } });
    expect(made.divider).toMatchObject({ kind: "line", line: { form: "line", color: "border", width: 1 } });
  });

  it("uses ids that cannot be mistaken for a chart or control type in the shared Add menu", () => {
    const widgetTypes = new Set<string>([...CHART_TYPES, ...CONTROL_TYPES_LIST]);
    for (const preset of DECORATION_PRESETS) expect(widgetTypes.has(preset)).toBe(false);
  });

  it("returns fresh objects, so editing one decoration never edits another", () => {
    const a = decorationFromPreset("rectangle", "a", { x: 0, y: 0, w: 1, h: 1 });
    const b = decorationFromPreset("rectangle", "b", { x: 0, y: 0, w: 1, h: 1 });
    expect(a.shape).not.toBe(b.shape);
    const t1 = decorationFromPreset("text", "t1", { x: 0, y: 0, w: 8, h: 3 });
    const t2 = decorationFromPreset("text", "t2", { x: 0, y: 0, w: 8, h: 3 });
    expect(t1.text).not.toBe(t2.text);
    expect(t1.text?.blocks).not.toBe(t2.text?.blocks);
  });

  it("provides default text content when omitted on a text decoration", () => {
    const empty = textOf({ id: "t", kind: "text", layout: { x: 0, y: 0, w: 8, h: 3 } });
    expect(empty.blocks.length).toBeGreaterThan(0);
  });
});
