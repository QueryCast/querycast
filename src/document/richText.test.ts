import { describe, expect, it } from "vitest";
import type { TextBlock } from "./types";
import {
  blockPlainText,
  deleteBackward,
  deleteForward,
  getSelectionState,
  insertPlainText,
  isSafeHref,
  normalizeBlocks,
  normalizeLinkInput,
  replaceRange,
  setBlockAlign,
  setBlockType,
  setLink,
  splitBlock,
  toggleMark,
  type TextSelection,
} from "./richText";

const sel = (sb: number, so: number, eb = sb, eo = so): TextSelection => ({
  anchor: { block: sb, offset: so },
  focus: { block: eb, offset: eo },
});

describe("safe link URLs", () => {
  it("accepts http, https, and mailto URLs", () => {
    for (const ok of [
      "https://example.com",
      "http://example.com/path?a=1#top",
      "HTTPS://Example.COM/Docs",
      "mailto:team@example.com",
      "mailto:team@example.com?subject=Report",
    ]) {
      expect(isSafeHref(ok)).toBe(true);
    }
  });

  it("rejects dangerous schemes, relative paths, control chars, and whitespace padding", () => {
    for (const bad of [
      "",
      "   ",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "  javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "//evil.example.com",
      "/relative/path",
      "example.com",
      "#section",
      "https://example.com\n",
      null,
      42,
    ]) {
      expect(isSafeHref(bad)).toBe(false);
    }
  });

  it("normalizes author link input while rejecting unsafe schemes", () => {
    expect(normalizeLinkInput("https://example.com/a")).toBe("https://example.com/a");
    expect(normalizeLinkInput("  http://example.com  ")).toBe("http://example.com");
    expect(normalizeLinkInput("mailto:hi@example.com")).toBe("mailto:hi@example.com");
    expect(normalizeLinkInput("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeLinkInput("team@example.com")).toBe("mailto:team@example.com");
    expect(normalizeLinkInput("javascript:alert(1)")).toBeNull();
    expect(normalizeLinkInput("data:text/html,hi")).toBeNull();
    expect(normalizeLinkInput("   ")).toBeNull();
  });
});

describe("normalizeBlocks", () => {
  it("merges adjacent identical runs, strips falsy marks and unsafe links, and ensures at least one block", () => {
    expect(normalizeBlocks([])).toEqual([{ type: "paragraph", runs: [] }]);
    const blocks: TextBlock[] = [
      {
        type: "paragraph",
        align: "left",
        runs: [
          { text: "Hello ", bold: false, italic: false },
          { text: "" },
          { text: "world" },
          { text: "!", bold: true },
          { text: "!", bold: true },
          { text: " bad", href: "javascript:alert(1)" },
        ],
      },
    ];
    expect(normalizeBlocks(blocks)).toEqual([
      {
        type: "paragraph",
        runs: [
          { text: "Hello world" },
          { text: "!!", bold: true },
          { text: " bad" },
        ],
      },
    ]);
  });
});

describe("rich-text editing operations", () => {
  it("toggles bold and italic on a partial range and across blocks, and toggles off when already applied", () => {
    const start: TextBlock[] = [{ type: "paragraph", runs: [{ text: "Quarterly revenue" }] }];
    const bolded = toggleMark(start, sel(0, 10, 0, 17), "bold");
    expect(bolded).toEqual([
      { type: "paragraph", runs: [{ text: "Quarterly " }, { text: "revenue", bold: true }] },
    ]);

    const both = toggleMark(bolded, sel(0, 10, 0, 17), "italic");
    expect(both).toEqual([
      { type: "paragraph", runs: [{ text: "Quarterly " }, { text: "revenue", bold: true, italic: true }] },
    ]);

    const unbolded = toggleMark(both, sel(0, 10, 0, 17), "bold");
    expect(unbolded).toEqual([
      { type: "paragraph", runs: [{ text: "Quarterly " }, { text: "revenue", italic: true }] },
    ]);

    const partial = toggleMark(start, sel(0, 9, 0, 0), "bold");
    expect(partial).toEqual([
      { type: "paragraph", runs: [{ text: "Quarterly", bold: true }, { text: " revenue" }] },
    ]);
  });

  it("applies, updates, and removes safe links while ignoring unsafe hrefs", () => {
    const start: TextBlock[] = [{ type: "paragraph", runs: [{ text: "See the docs here" }] }];
    const linked = setLink(start, sel(0, 8, 0, 12), "https://example.com");
    expect(linked).toEqual([
      {
        type: "paragraph",
        runs: [{ text: "See the " }, { text: "docs", href: "https://example.com" }, { text: " here" }],
      },
    ]);

    expect(setLink(start, sel(0, 8, 0, 12), "javascript:alert(1)")).toEqual(start);

    const unlinked = setLink(linked, sel(0, 10), null);
    expect(unlinked).toEqual(start);
  });

  it("switches block types (heading levels, bullet list, paragraph) and toggles back to paragraph", () => {
    const start: TextBlock[] = [
      { type: "paragraph", runs: [{ text: "Summary" }] },
      { type: "paragraph", runs: [{ text: "Point A" }] },
    ];
    const h1 = setBlockType(start, sel(0, 0), "heading", 1);
    expect(h1[0]).toEqual({ type: "heading", level: 1, runs: [{ text: "Summary" }] });

    const back = setBlockType(h1, sel(0, 0), "heading", 1);
    expect(back[0]).toEqual({ type: "paragraph", runs: [{ text: "Summary" }] });

    const list = setBlockType(start, sel(0, 2, 1, 4), "listItem");
    expect(list).toEqual([
      { type: "listItem", runs: [{ text: "Summary" }] },
      { type: "listItem", runs: [{ text: "Point A" }] },
    ]);
    expect(setBlockType(list, sel(0, 0, 1, 0), "listItem")).toEqual(start);
  });

  it("sets alignment on touched blocks and omits default left alignment", () => {
    const start: TextBlock[] = [{ type: "heading", level: 2, runs: [{ text: "Title" }] }];
    const centered = setBlockAlign(start, sel(0, 0), "center");
    expect(centered[0]).toEqual({ type: "heading", level: 2, align: "center", runs: [{ text: "Title" }] });
    const left = setBlockAlign(centered, sel(0, 0), "left");
    expect(left[0]).toEqual({ type: "heading", level: 2, runs: [{ text: "Title" }] });
    expect("align" in left[0]!).toBe(false);
  });

  it("inserts text, splits blocks (handling headings and empty list items), and deletes backward/forward", () => {
    let blocks: TextBlock[] = [{ type: "heading", level: 2, runs: [{ text: "Hello world" }] }];

    const r1 = replaceRange(blocks, sel(0, 6, 0, 11), "QueryCast");
    expect(blockPlainText(r1.blocks[0]!)).toBe("Hello QueryCast");
    expect(r1.caret).toEqual({ block: 0, offset: 15 });

    const r2 = splitBlock(r1.blocks, sel(0, 15));
    expect(r2.blocks).toEqual([
      { type: "heading", level: 2, runs: [{ text: "Hello QueryCast" }] },
      { type: "paragraph", runs: [] },
    ]);
    expect(r2.caret).toEqual({ block: 1, offset: 0 });

    const listBlocks: TextBlock[] = [
      { type: "listItem", runs: [{ text: "First" }] },
      { type: "listItem", runs: [] },
    ];
    const r3 = splitBlock(listBlocks, sel(1, 0));
    expect(r3.blocks).toEqual([
      { type: "listItem", runs: [{ text: "First" }] },
      { type: "paragraph", runs: [] },
    ]);

    const list2: TextBlock[] = [
      { type: "paragraph", runs: [{ text: "Intro" }] },
      { type: "listItem", runs: [{ text: "Item" }] },
    ];
    const b1 = deleteBackward(list2, sel(1, 0));
    expect(b1.blocks[1]).toEqual({ type: "paragraph", runs: [{ text: "Item" }] });
    const b2 = deleteBackward(b1.blocks, sel(1, 0));
    expect(b2.blocks).toEqual([{ type: "paragraph", runs: [{ text: "IntroItem" }] }]);
    expect(b2.caret).toEqual({ block: 0, offset: 5 });

    const f1 = deleteForward(b1.blocks, sel(0, 5));
    expect(f1.blocks).toEqual([{ type: "paragraph", runs: [{ text: "IntroItem" }] }]);
    expect(f1.caret).toEqual({ block: 0, offset: 5 });

    const pasted = insertPlainText([{ type: "paragraph", runs: [{ text: "AB" }] }], sel(0, 1), "1\n<b>2</b>");
    expect(pasted.blocks).toEqual([
      { type: "paragraph", runs: [{ text: "A1" }] },
      { type: "paragraph", runs: [{ text: "<b>2</b>B" }] },
    ]);
    expect(pasted.caret).toEqual({ block: 1, offset: 8 });
  });

  it("reports active toolbar state for a selection", () => {
    const blocks: TextBlock[] = [
      {
        type: "heading",
        level: 2,
        align: "center",
        runs: [
          { text: "Bold ", bold: true },
          { text: "Link", bold: true, italic: true, href: "https://example.com" },
        ],
      },
    ];
    expect(getSelectionState(blocks, sel(0, 5, 0, 9))).toEqual({
      bold: true,
      italic: true,
      href: "https://example.com",
      blockType: "heading",
      headingLevel: 2,
      align: "center",
    });
    expect(getSelectionState(blocks, sel(0, 0, 0, 9))).toEqual({
      bold: true,
      italic: false,
      href: null,
      blockType: "heading",
      headingLevel: 2,
      align: "center",
    });
  });
});
