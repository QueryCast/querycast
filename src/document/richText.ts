import type { HeadingLevel, TextAlign, TextBlock, TextRun } from "./types";

export type TextPoint = { block: number; offset: number };
export type TextSelection = { anchor: TextPoint; focus: TextPoint };
export type TextMarks = { bold?: boolean; italic?: boolean; href?: string };

export type SelectionState = {
  bold: boolean;
  italic: boolean;
  href: string | null;
  blockType: TextBlock["type"];
  headingLevel: HeadingLevel | null;
  align: TextAlign;
};

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isSafeHref(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.trim() !== value || CONTROL_CHARS.test(value)) return false;
  try {
    return SAFE_PROTOCOLS.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

export function normalizeLinkInput(raw: string): string | null {
  const s = raw.trim();
  if (!s || CONTROL_CHARS.test(s)) return null;
  if (SCHEME_PREFIX.test(s)) return isSafeHref(s) ? s : null;
  if (EMAIL_LIKE.test(s)) {
    const candidate = `mailto:${s}`;
    return isSafeHref(candidate) ? candidate : null;
  }
  if (s.startsWith("/") || s.startsWith("#") || /\s/.test(s)) return null;
  const candidate = `https://${s}`;
  return isSafeHref(candidate) ? candidate : null;
}

export function blockPlainText(block: TextBlock): string {
  let out = "";
  for (const r of block.runs) out += r.text;
  return out;
}

function sameMarks(a: TextMarks, b: TextMarks): boolean {
  return Boolean(a.bold) === Boolean(b.bold) && Boolean(a.italic) === Boolean(b.italic) && (a.href ?? "") === (b.href ?? "");
}

function makeRun(text: string, marks: TextMarks): TextRun {
  const run: TextRun = { text };
  if (marks.bold) run.bold = true;
  if (marks.italic) run.italic = true;
  if (marks.href && isSafeHref(marks.href)) run.href = marks.href;
  return run;
}

export function normalizeRuns(runs: readonly TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const r of runs) {
    if (!r.text) continue;
    const clean = makeRun(r.text, r);
    const prev = out[out.length - 1];
    if (prev && sameMarks(prev, clean)) prev.text += clean.text;
    else out.push(clean);
  }
  return out;
}

function makeBlock(type: TextBlock["type"], runs: readonly TextRun[], align?: TextAlign, level?: HeadingLevel): TextBlock {
  const cleanRuns = normalizeRuns(runs);
  const a = align && align !== "left" ? { align } : {};
  if (type === "heading") return { type: "heading", level: level ?? 2, ...a, runs: cleanRuns };
  return { type, ...a, runs: cleanRuns };
}

export function normalizeBlocks(blocks: readonly TextBlock[]): TextBlock[] {
  if (blocks.length === 0) return [{ type: "paragraph", runs: [] }];
  return blocks.map((b) => makeBlock(b.type, b.runs, b.align, b.type === "heading" ? b.level : undefined));
}

function clampPoint(blocks: readonly TextBlock[], p: TextPoint): TextPoint {
  const block = Math.max(0, Math.min(blocks.length - 1, p.block));
  const len = blockPlainText(blocks[block]!).length;
  return { block, offset: Math.max(0, Math.min(len, p.offset)) };
}

export function normalizeSelection(blocks: readonly TextBlock[], sel: TextSelection): { start: TextPoint; end: TextPoint; collapsed: boolean } {
  const a = clampPoint(blocks, sel.anchor);
  const f = clampPoint(blocks, sel.focus);
  const forward = a.block < f.block || (a.block === f.block && a.offset <= f.offset);
  const start = forward ? a : f;
  const end = forward ? f : a;
  return { start, end, collapsed: start.block === end.block && start.offset === end.offset };
}

function sliceRuns(runs: readonly TextRun[], from: number, to: number): TextRun[] {
  if (to <= from) return [];
  const out: TextRun[] = [];
  let pos = 0;
  for (const r of runs) {
    const end = pos + r.text.length;
    if (end > from && pos < to) {
      const s = Math.max(0, from - pos);
      const e = Math.min(r.text.length, to - pos);
      if (e > s) out.push(makeRun(r.text.slice(s, e), r));
    }
    pos = end;
  }
  return out;
}

function mapRunsInRange(runs: readonly TextRun[], from: number, to: number, len: number, fn: (r: TextRun) => TextRun): TextRun[] {
  return normalizeRuns([
    ...sliceRuns(runs, 0, from),
    ...sliceRuns(runs, from, to).map(fn),
    ...sliceRuns(runs, to, len),
  ]);
}

function runInfoAt(runs: readonly TextRun[], offset: number): { run: TextRun; start: number; end: number } | null {
  let pos = 0;
  for (const run of runs) {
    const end = pos + run.text.length;
    // Prefer the character immediately before the caret when offset > 0 (standard typing affinity).
    if (offset > 0 ? offset > pos && offset <= end : offset >= pos && offset < end) {
      return { run, start: pos, end };
    }
    pos = end;
  }
  return null;
}

function marksForInsert(runs: readonly TextRun[], offset: number): TextMarks {
  const info = runInfoAt(runs, offset);
  if (!info) return {};
  const marks: TextMarks = {};
  if (info.run.bold) marks.bold = true;
  if (info.run.italic) marks.italic = true;
  // Continue a link only when typing strictly inside it, not right after its closing boundary.
  if (info.run.href && offset > info.start && offset < info.end) marks.href = info.run.href;
  return marks;
}

export function getSelectionState(blocks: readonly TextBlock[], sel: TextSelection): SelectionState {
  const norm = normalizeBlocks(blocks);
  const { start, end, collapsed } = normalizeSelection(norm, sel);
  const first = norm[start.block]!;
  const base = {
    blockType: first.type,
    headingLevel: first.type === "heading" ? first.level : null,
    align: first.align ?? "left",
  };
  if (collapsed) {
    const info = runInfoAt(first.runs, start.offset);
    return {
      ...base,
      bold: Boolean(info?.run.bold),
      italic: Boolean(info?.run.italic),
      href: info?.run.href ?? null,
    };
  }
  const selectedRuns: TextRun[] = [];
  for (let b = start.block; b <= end.block; b++) {
    const blk = norm[b]!;
    const len = blockPlainText(blk).length;
    const from = b === start.block ? start.offset : 0;
    const to = b === end.block ? end.offset : len;
    selectedRuns.push(...sliceRuns(blk.runs, from, to));
  }
  if (selectedRuns.length === 0) return { ...base, bold: false, italic: false, href: null };
  const firstHref = selectedRuns[0]!.href ?? null;
  return {
    ...base,
    bold: selectedRuns.every((r) => Boolean(r.bold)),
    italic: selectedRuns.every((r) => Boolean(r.italic)),
    href: firstHref && selectedRuns.every((r) => r.href === firstHref) ? firstHref : null,
  };
}

export function toggleMark(blocks: readonly TextBlock[], sel: TextSelection, mark: "bold" | "italic"): TextBlock[] {
  const norm = normalizeBlocks(blocks);
  const { start, end, collapsed } = normalizeSelection(norm, sel);
  if (collapsed) return norm;
  const active = getSelectionState(norm, sel)[mark];
  const nextVal = !active;
  return norm.map((blk, idx) => {
    if (idx < start.block || idx > end.block) return blk;
    const len = blockPlainText(blk).length;
    const from = idx === start.block ? start.offset : 0;
    const to = idx === end.block ? end.offset : len;
    const runs = mapRunsInRange(blk.runs, from, to, len, (r) => makeRun(r.text, { ...r, [mark]: nextVal }));
    return makeBlock(blk.type, runs, blk.align, blk.type === "heading" ? blk.level : undefined);
  });
}

export function setLink(blocks: readonly TextBlock[], sel: TextSelection, href: string | null): TextBlock[] {
  if (href !== null && !isSafeHref(href)) return normalizeBlocks(blocks);
  const norm = normalizeBlocks(blocks);
  const { start, end, collapsed } = normalizeSelection(norm, sel);
  if (collapsed) {
    const blk = norm[start.block]!;
    const info = runInfoAt(blk.runs, start.offset);
    if (info?.run.href) {
      const len = blockPlainText(blk).length;
      const runs = mapRunsInRange(blk.runs, info.start, info.end, len, (r) =>
        makeRun(r.text, { bold: r.bold, italic: r.italic, href: href ?? undefined }),
      );
      return norm.map((b, i) => (i === start.block ? makeBlock(b.type, runs, b.align, b.type === "heading" ? b.level : undefined) : b));
    }
    if (href !== null) {
      return replaceRange(norm, sel, href, { ...marksForInsert(blk.runs, start.offset), href }).blocks;
    }
    return norm;
  }
  return norm.map((blk, idx) => {
    if (idx < start.block || idx > end.block) return blk;
    const len = blockPlainText(blk).length;
    const from = idx === start.block ? start.offset : 0;
    const to = idx === end.block ? end.offset : len;
    const runs = mapRunsInRange(blk.runs, from, to, len, (r) =>
      makeRun(r.text, { bold: r.bold, italic: r.italic, href: href ?? undefined }),
    );
    return makeBlock(blk.type, runs, blk.align, blk.type === "heading" ? blk.level : undefined);
  });
}

export function setBlockType(
  blocks: readonly TextBlock[],
  sel: TextSelection,
  type: TextBlock["type"],
  level: HeadingLevel = 2,
): TextBlock[] {
  const norm = normalizeBlocks(blocks);
  const { start, end } = normalizeSelection(norm, sel);
  const touched = norm.slice(start.block, end.block + 1);
  const toggleOff =
    (type === "heading" && touched.every((b) => b.type === "heading" && b.level === level)) ||
    (type === "listItem" && touched.every((b) => b.type === "listItem"));
  const targetType: TextBlock["type"] = toggleOff ? "paragraph" : type;
  return norm.map((blk, idx) => {
    if (idx < start.block || idx > end.block) return blk;
    return makeBlock(targetType, blk.runs, blk.align, targetType === "heading" ? level : undefined);
  });
}

export function setBlockAlign(blocks: readonly TextBlock[], sel: TextSelection, align: TextAlign): TextBlock[] {
  const norm = normalizeBlocks(blocks);
  const { start, end } = normalizeSelection(norm, sel);
  return norm.map((blk, idx) => {
    if (idx < start.block || idx > end.block) return blk;
    return makeBlock(blk.type, blk.runs, align, blk.type === "heading" ? blk.level : undefined);
  });
}

export function replaceRange(
  blocks: readonly TextBlock[],
  sel: TextSelection,
  text: string,
  explicitMarks?: TextMarks,
): { blocks: TextBlock[]; caret: TextPoint } {
  const norm = normalizeBlocks(blocks);
  const { start, end } = normalizeSelection(norm, sel);
  const startBlk = norm[start.block]!;
  const endBlk = norm[end.block]!;
  const endLen = blockPlainText(endBlk).length;
  const before = sliceRuns(startBlk.runs, 0, start.offset);
  const after = sliceRuns(endBlk.runs, end.offset, endLen);
  const marks = explicitMarks ?? marksForInsert(startBlk.runs, start.offset);
  const inserted = text.length > 0 ? [makeRun(text, marks)] : [];
  const merged = makeBlock(
    startBlk.type,
    [...before, ...inserted, ...after],
    startBlk.align,
    startBlk.type === "heading" ? startBlk.level : undefined,
  );
  const next = [...norm.slice(0, start.block), merged, ...norm.slice(end.block + 1)];
  return { blocks: next, caret: { block: start.block, offset: start.offset + text.length } };
}

export function splitBlock(blocks: readonly TextBlock[], sel: TextSelection): { blocks: TextBlock[]; caret: TextPoint } {
  const base = replaceRange(blocks, sel, "");
  const norm = base.blocks;
  const { block: bIdx, offset } = base.caret;
  const blk = norm[bIdx]!;
  const len = blockPlainText(blk).length;

  if (blk.type === "listItem" && len === 0) {
    const next = norm.map((b, i) => (i === bIdx ? makeBlock("paragraph", [], b.align) : b));
    return { blocks: next, caret: { block: bIdx, offset: 0 } };
  }

  const before = sliceRuns(blk.runs, 0, offset);
  const after = sliceRuns(blk.runs, offset, len);
  const first = makeBlock(blk.type, before, blk.align, blk.type === "heading" ? blk.level : undefined);
  const secondType: TextBlock["type"] = blk.type === "listItem" ? "listItem" : "paragraph";
  const second = makeBlock(secondType, after, blk.align);
  const next = [...norm.slice(0, bIdx), first, second, ...norm.slice(bIdx + 1)];
  return { blocks: next, caret: { block: bIdx + 1, offset: 0 } };
}

function stepBack(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const code = text.charCodeAt(offset - 1);
  if (offset >= 2 && code >= 0xdc00 && code <= 0xdfff) return offset - 2;
  return offset - 1;
}

function stepForward(text: string, offset: number): number {
  if (offset >= text.length) return text.length;
  const code = text.charCodeAt(offset);
  if (offset + 1 < text.length && code >= 0xd800 && code <= 0xdbff) return offset + 2;
  return offset + 1;
}

export function deleteBackward(blocks: readonly TextBlock[], sel: TextSelection): { blocks: TextBlock[]; caret: TextPoint } {
  const norm = normalizeBlocks(blocks);
  const { start, collapsed } = normalizeSelection(norm, sel);
  if (!collapsed) return replaceRange(norm, sel, "");
  const blk = norm[start.block]!;
  if (start.offset > 0) {
    const prev = stepBack(blockPlainText(blk), start.offset);
    return replaceRange(norm, { anchor: { block: start.block, offset: prev }, focus: start }, "");
  }
  if (blk.type !== "paragraph") {
    const next = norm.map((b, i) => (i === start.block ? makeBlock("paragraph", b.runs, b.align) : b));
    return { blocks: next, caret: { block: start.block, offset: 0 } };
  }
  if (start.block === 0) return { blocks: norm, caret: { block: 0, offset: 0 } };
  const prevBlk = norm[start.block - 1]!;
  const prevLen = blockPlainText(prevBlk).length;
  const merged = makeBlock(
    prevBlk.type,
    [...prevBlk.runs, ...blk.runs],
    prevBlk.align,
    prevBlk.type === "heading" ? prevBlk.level : undefined,
  );
  const next = [...norm.slice(0, start.block - 1), merged, ...norm.slice(start.block + 1)];
  return { blocks: next, caret: { block: start.block - 1, offset: prevLen } };
}

export function deleteForward(blocks: readonly TextBlock[], sel: TextSelection): { blocks: TextBlock[]; caret: TextPoint } {
  const norm = normalizeBlocks(blocks);
  const { start, collapsed } = normalizeSelection(norm, sel);
  if (!collapsed) return replaceRange(norm, sel, "");
  const blk = norm[start.block]!;
  const text = blockPlainText(blk);
  if (start.offset < text.length) {
    const nextOff = stepForward(text, start.offset);
    return replaceRange(norm, { anchor: start, focus: { block: start.block, offset: nextOff } }, "");
  }
  if (start.block >= norm.length - 1) return { blocks: norm, caret: start };
  const nextBlk = norm[start.block + 1]!;
  const merged = makeBlock(
    blk.type,
    [...blk.runs, ...nextBlk.runs],
    blk.align,
    blk.type === "heading" ? blk.level : undefined,
  );
  const next = [...norm.slice(0, start.block), merged, ...norm.slice(start.block + 2)];
  return { blocks: next, caret: start };
}

export function insertPlainText(
  blocks: readonly TextBlock[],
  sel: TextSelection,
  rawText: string,
  explicitMarks?: TextMarks,
): { blocks: TextBlock[]; caret: TextPoint } {
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  let res = replaceRange(blocks, sel, lines[0]!, explicitMarks);
  for (let i = 1; i < lines.length; i++) {
    res = splitBlock(res.blocks, { anchor: res.caret, focus: res.caret });
    if (lines[i]!.length > 0) {
      res = replaceRange(res.blocks, { anchor: res.caret, focus: res.caret }, lines[i]!, explicitMarks);
    }
  }
  return res;
}
