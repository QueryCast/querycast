import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { resolveColor } from "../../document/colors";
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
  type TextMarks,
  type TextPoint,
  type TextSelection,
} from "../../document/richText";
import type { HeadingLevel, TextAlign, TextBlock, TextContent, TextRun, Theme } from "../../document/types";
import { useAnchorGeometry } from "../../hooks/useAnchorGeometry";
import { APPLE, isShortcut } from "../../ui/shortcuts";
import { Icon } from "../ui/Icon";
import { RichTextBlocks } from "./RichTextView";

function domPointToTextPoint(root: HTMLElement, node: Node, domOffset: number, blockCount: number): TextPoint | null {
  if (!root.contains(node)) return null;
  if (node === root) {
    if (domOffset <= 0) return { block: 0, offset: 0 };
    const last = Math.max(0, blockCount - 1);
    const lastEl = root.querySelector<HTMLElement>(`[data-block-index="${last}"]`);
    return { block: last, offset: lastEl?.textContent?.length ?? 0 };
  }
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  const blockEl = el?.closest<HTMLElement>("[data-block-index]");
  if (!blockEl || !root.contains(blockEl)) return null;
  const block = Number(blockEl.dataset.blockIndex);
  if (!Number.isInteger(block) || block < 0 || block >= blockCount) return null;
  try {
    const r = document.createRange();
    r.setStart(blockEl, 0);
    r.setEnd(node, domOffset);
    return { block, offset: r.toString().length };
  } catch {
    return { block, offset: 0 };
  }
}

function readDomSelection(root: HTMLElement, blockCount: number): TextSelection | null {
  const domSel = window.getSelection();
  if (!domSel || domSel.rangeCount === 0 || !domSel.anchorNode || !domSel.focusNode) return null;
  const anchor = domPointToTextPoint(root, domSel.anchorNode, domSel.anchorOffset, blockCount);
  const focus = domPointToTextPoint(root, domSel.focusNode, domSel.focusOffset, blockCount);
  if (!anchor || !focus) return null;
  return { anchor, focus };
}

function textPointToDomPoint(root: HTMLElement, point: TextPoint): { node: Node; offset: number } | null {
  const blockEl = root.querySelector<HTMLElement>(`[data-block-index="${point.block}"]`);
  if (!blockEl) return null;
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  let seen = 0;
  let lastText: Text | null = null;
  for (let cur = walker.nextNode() as Text | null; cur; cur = walker.nextNode() as Text | null) {
    lastText = cur;
    const len = cur.data.length;
    if (point.offset <= seen + len) {
      return { node: cur, offset: Math.max(0, point.offset - seen) };
    }
    seen += len;
  }
  if (lastText) return { node: lastText, offset: lastText.data.length };
  return { node: blockEl, offset: 0 };
}

function writeDomSelection(root: HTMLElement, sel: TextSelection): void {
  const start = textPointToDomPoint(root, sel.anchor);
  const end = textPointToDomPoint(root, sel.focus);
  const domSel = window.getSelection();
  if (!start || !end || !domSel) return;
  try {
    domSel.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
  } catch {
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    domSel.removeAllRanges();
    domSel.addRange(range);
  }
}

/** Safety-net DOM reader (used only if an IME or synthetic input mutates DOM outside beforeinput). Never reads innerHTML. */
function collectRunsFromNode(node: Node, marks: TextMarks, out: TextRun[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    if (text) out.push({ text, ...marks });
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === "br") return;
  const nextMarks: TextMarks = { ...marks };
  if (tag === "strong" || tag === "b") nextMarks.bold = true;
  if (tag === "em" || tag === "i") nextMarks.italic = true;
  if (tag === "a") {
    const href = el.getAttribute("href");
    if (href && isSafeHref(href)) nextMarks.href = href;
  }
  for (const child of Array.from(el.childNodes)) collectRunsFromNode(child, nextMarks, out);
}

function readBlocksFromDom(root: HTMLElement): TextBlock[] {
  const blockEls = Array.from(root.querySelectorAll<HTMLElement>("[data-block-index]"));
  if (blockEls.length === 0) {
    const text = root.textContent ?? "";
    return normalizeBlocks(text.split("\n").map((line) => ({ type: "paragraph", runs: line ? [{ text: line }] : [] })));
  }
  const blocks: TextBlock[] = [];
  for (const el of blockEls) {
    const tag = el.tagName.toLowerCase();
    const rawAlign = el.style.textAlign;
    const align: TextAlign | undefined = rawAlign === "center" || rawAlign === "right" ? rawAlign : undefined;
    const runs: TextRun[] = [];
    collectRunsFromNode(el, {}, runs);
    if (tag === "h1" || tag === "h2" || tag === "h3") {
      blocks.push({ type: "heading", level: Number(tag[1]) as HeadingLevel, ...(align ? { align } : {}), runs });
    } else if (tag === "li") {
      blocks.push({ type: "listItem", ...(align ? { align } : {}), runs });
    } else {
      blocks.push({ type: "paragraph", ...(align ? { align } : {}), runs });
    }
  }
  return normalizeBlocks(blocks);
}

type Props = {
  content: TextContent;
  theme: Theme;
  anchorEl: HTMLElement | null;
  onChange: (blocks: TextBlock[], coalesceKey?: string) => void;
  onExit: () => void;
};

// Renders only through React elements (`RichTextBlocks`), never `dangerouslySetInnerHTML`.
export function RichTextEditor({ content, theme, anchorEl, onChange, onExit }: Props) {
  const editorRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);

  const blocks = content.blocks;

  const [renderEpoch, bumpEpoch] = useReducer((n: number) => n + 1, 0);
  const endPoint = (): TextPoint => {
    const last = Math.max(0, blocks.length - 1);
    return { block: last, offset: blockPlainText(blocks[last]!).length };
  };
  const [selection, setSelection] = useState<TextSelection>(() => {
    const p = endPoint();
    return { anchor: p, focus: p };
  });

  const pendingRestoreRef = useRef<TextSelection | null>(selection);
  const [pendingMarks, setPendingMarks] = useState<TextMarks | null>(null);

  const [linkOpen, setLinkOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);

  const commit = (nextBlocks: TextBlock[], nextSel: TextSelection, coalesceKey?: string) => {
    pendingRestoreRef.current = nextSel;
    setSelection(nextSel);
    onChange(nextBlocks, coalesceKey);
  };

  useLayoutEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const toRestore = pendingRestoreRef.current;
    if (!toRestore) return;
    pendingRestoreRef.current = null;
    if (!linkOpen && document.activeElement !== root) {
      root.focus({ preventScroll: true });
    }
    if (document.activeElement === root) {
      writeDomSelection(root, toRestore);
    }
  }, [blocks, renderEpoch, linkOpen]);

  const handleSelectionChange = useEffectEvent(() => {
    const root = editorRef.current;
    if (!root || document.activeElement !== root) return;
    const sel = readDomSelection(root, blocks.length);
    if (!sel) return;
    if (
      selection.anchor.block !== sel.anchor.block ||
      selection.anchor.offset !== sel.anchor.offset ||
      selection.focus.block !== sel.focus.block ||
      selection.focus.offset !== sel.focus.offset
    ) {
      setSelection(sel);
      setPendingMarks(null);
    }
  });

  useEffect(() => {
    const onSelectionChange = () => handleSelectionChange();
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  const handleBeforeInput = useEffectEvent((e: InputEvent) => {
    const root = editorRef.current;
    if (!root || e.isComposing || e.inputType.includes("Composition")) return;
    const curSel = readDomSelection(root, blocks.length) ?? selection;

    if (e.inputType === "insertText" && typeof e.data === "string") {
      e.preventDefault();
      const res = replaceRange(blocks, curSel, e.data, pendingMarks ?? undefined);
      commit(res.blocks, { anchor: res.caret, focus: res.caret }, "text-type");
      return;
    }
    if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") {
      e.preventDefault();
      const res = splitBlock(blocks, curSel);
      setPendingMarks(null);
      commit(res.blocks, { anchor: res.caret, focus: res.caret });
      return;
    }
    if (e.inputType === "deleteContentBackward" || e.inputType === "deleteWordBackward" || e.inputType === "deleteSoftLineBackward") {
      e.preventDefault();
      const ranges = e.getTargetRanges?.() ?? [];
      if (ranges.length > 0 && e.inputType !== "deleteContentBackward") {
        const r = ranges[0]!;
        const a = domPointToTextPoint(root, r.startContainer, r.startOffset, blocks.length);
        const f = domPointToTextPoint(root, r.endContainer, r.endOffset, blocks.length);
        if (a && f) {
          const res = replaceRange(blocks, { anchor: a, focus: f }, "");
          commit(res.blocks, { anchor: res.caret, focus: res.caret }, "text-delete");
          return;
        }
      }
      const res = deleteBackward(blocks, curSel);
      commit(res.blocks, { anchor: res.caret, focus: res.caret }, "text-delete");
      return;
    }
    if (e.inputType === "deleteContentForward" || e.inputType === "deleteWordForward") {
      e.preventDefault();
      const res = deleteForward(blocks, curSel);
      commit(res.blocks, { anchor: res.caret, focus: res.caret }, "text-delete");
      return;
    }
    if (e.inputType === "deleteByCut") {
      e.preventDefault();
      const res = replaceRange(blocks, curSel, "");
      commit(res.blocks, { anchor: res.caret, focus: res.caret });
      return;
    }
    if (e.inputType === "insertFromPaste") {
      e.preventDefault();
      const text = e.dataTransfer?.getData("text/plain") ?? "";
      if (text) {
        const res = insertPlainText(blocks, curSel, text, pendingMarks ?? undefined);
        commit(res.blocks, { anchor: res.caret, focus: res.caret });
      }
    }
  });

  // beforeinput keeps React in full control of the DOM: the browser never mutates it.
  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const onBeforeInput = (e: InputEvent) => handleBeforeInput(e);
    root.addEventListener("beforeinput", onBeforeInput);
    return () => root.removeEventListener("beforeinput", onBeforeInput);
  }, [renderEpoch]);

  const activeSel = selection;
  const state = getSelectionState(blocks, activeSel);
  const isBold = pendingMarks?.bold ?? state.bold;
  const isItalic = pendingMarks?.italic ?? state.italic;

  const isCollapsed =
    activeSel.anchor.block === activeSel.focus.block && activeSel.anchor.offset === activeSel.focus.offset;

  const onToggleMark = (mark: "bold" | "italic") => {
    const root = editorRef.current;
    const curSel = (root && document.activeElement === root ? readDomSelection(root, blocks.length) : null) ?? selection;
    const collapsed = curSel.anchor.block === curSel.focus.block && curSel.anchor.offset === curSel.focus.offset;
    if (collapsed) {
      const curState = getSelectionState(blocks, curSel);
      const base = pendingMarks ?? {
        ...(curState.bold ? { bold: true } : {}),
        ...(curState.italic ? { italic: true } : {}),
      };
      const next: TextMarks = { ...base };
      if (next[mark]) delete next[mark];
      else next[mark] = true;
      setPendingMarks(next);
      root?.focus({ preventScroll: true });
      return;
    }
    const nextBlocks = toggleMark(blocks, curSel, mark);
    commit(nextBlocks, curSel);
  };

  const onBlockType = (type: TextBlock["type"], level?: HeadingLevel) => {
    const root = editorRef.current;
    const curSel = (root && document.activeElement === root ? readDomSelection(root, blocks.length) : null) ?? selection;
    const nextBlocks = setBlockType(blocks, curSel, type, level);
    commit(nextBlocks, curSel);
  };

  const onAlign = (align: TextAlign) => {
    const root = editorRef.current;
    const curSel = (root && document.activeElement === root ? readDomSelection(root, blocks.length) : null) ?? selection;
    const nextBlocks = setBlockAlign(blocks, curSel, align);
    commit(nextBlocks, curSel);
  };

  const openLinkBar = () => {
    const root = editorRef.current;
    const curSel = (root && document.activeElement === root ? readDomSelection(root, blocks.length) : null) ?? selection;
    setSelection(curSel);
    const curState = getSelectionState(blocks, curSel);
    setLinkDraft(curState.href ?? "");
    setLinkError(null);
    setLinkOpen(true);
    requestAnimationFrame(() => linkInputRef.current?.focus());
  };

  const applyLink = () => {
    const raw = linkDraft.trim();
    if (!raw) {
      const nextBlocks = setLink(blocks, selection, null);
      setLinkOpen(false);
      setLinkError(null);
      commit(nextBlocks, selection);
      return;
    }
    const normalized = normalizeLinkInput(raw);
    if (!normalized) {
      setLinkError("Use an http://, https://, or mailto: link");
      return;
    }
    const curSel = selection;
    const wasCollapsed = curSel.anchor.block === curSel.focus.block && curSel.anchor.offset === curSel.focus.offset;
    const hadHref = Boolean(getSelectionState(blocks, curSel).href);
    const nextBlocks = setLink(blocks, curSel, normalized);
    const nextSel =
      wasCollapsed && !hadHref
        ? {
            anchor: { block: curSel.anchor.block, offset: curSel.anchor.offset + normalized.length },
            focus: { block: curSel.anchor.block, offset: curSel.anchor.offset + normalized.length },
          }
        : curSel;
    setLinkOpen(false);
    setLinkError(null);
    commit(nextBlocks, nextSel);
  };

  const removeLink = () => {
    const nextBlocks = setLink(blocks, selection, null);
    setLinkOpen(false);
    setLinkError(null);
    commit(nextBlocks, selection);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (linkOpen) {
        setLinkOpen(false);
        setLinkError(null);
        editorRef.current?.focus({ preventScroll: true });
      } else {
        onExit();
      }
      return;
    }
    if (isShortcut(e.nativeEvent, "bold")) {
      e.preventDefault();
      onToggleMark("bold");
    } else if (isShortcut(e.nativeEvent, "italic")) {
      e.preventDefault();
      onToggleMark("italic");
    } else if (isShortcut(e.nativeEvent, "link") && !(APPLE && e.ctrlKey)) {
      // ⌃K on a Mac deletes to the end of the line, so only ⌘K adds a link there.
      e.preventDefault();
      openLinkBar();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault();
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    const root = editorRef.current;
    const curSel = (root ? readDomSelection(root, blocks.length) : null) ?? selection;
    const res = insertPlainText(blocks, curSel, text, pendingMarks ?? undefined);
    commit(res.blocks, { anchor: res.caret, focus: res.caret });
  };

  // Fallback for IME composition or synthetic Playwright `.fill()` that bypasses beforeinput.
  // While a composition is in progress the browser owns the DOM: re-keying the editable would end the composition,
  // so input events are ignored until `compositionend` syncs the final text.
  const composingRef = useRef(false);
  const syncFromDom = () => {
    const root = editorRef.current;
    if (!root) return;
    const parsed = readBlocksFromDom(root);
    const sel = readDomSelection(root, parsed.length) ?? {
      anchor: { block: parsed.length - 1, offset: blockPlainText(parsed[parsed.length - 1]!).length },
      focus: { block: parsed.length - 1, offset: blockPlainText(parsed[parsed.length - 1]!).length },
    };
    bumpEpoch();
    commit(parsed, sel, "text-type");
  };

  const handleBlur = (e: React.FocusEvent) => {
    const related = e.relatedTarget as Node | null;
    if (related && (editorRef.current?.contains(related) || toolbarRef.current?.contains(related))) return;
    if (linkOpen) return;
    onExit();
  };

  return (
    <>
      <div
        key={renderEpoch}
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Text box editor"
        data-text-editor
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onInput={(e) => {
          if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
          syncFromDom();
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          syncFromDom();
        }}
        onBlur={handleBlur}
        className="qc-nodrag h-full w-full cursor-text overflow-auto break-words px-3 py-2 space-y-1 outline-none"
        style={{
          fontFamily: theme.fontFamily,
          color: resolveColor(content.color ?? "text", theme),
          background: resolveColor(content.background ?? "transparent", theme),
          borderRadius: content.background && content.background !== "transparent" ? theme.radius : undefined,
        }}
      >
        <RichTextBlocks blocks={blocks} theme={theme} interactiveLinks={false} />
      </div>
      <FormattingToolbar
        ref={toolbarRef}
        anchor={anchorEl}
        bold={isBold}
        italic={isItalic}
        href={state.href}
        blockType={state.blockType}
        headingLevel={state.headingLevel}
        align={state.align}
        hasSelection={!isCollapsed}
        linkOpen={linkOpen}
        linkDraft={linkDraft}
        linkError={linkError}
        linkInputRef={linkInputRef}
        onBold={() => onToggleMark("bold")}
        onItalic={() => onToggleMark("italic")}
        onHeading={(level) => onBlockType("heading", level)}
        onList={() => onBlockType("listItem")}
        onAlign={onAlign}
        onOpenLink={openLinkBar}
        onLinkDraft={(v) => {
          setLinkDraft(v);
          if (linkError) setLinkError(null);
        }}
        onApplyLink={applyLink}
        onRemoveLink={removeLink}
        onCloseLink={() => {
          setLinkOpen(false);
          setLinkError(null);
          editorRef.current?.focus({ preventScroll: true });
        }}
      />
    </>
  );
}

function ToolbarButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`inline-flex h-7 min-w-7 items-center justify-center rounded px-1.5 text-xs font-medium transition-colors ${
        active ? "bg-indigo-100 text-indigo-700" : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
      }`}
    >
      {children}
    </button>
  );
}

function FormattingToolbar({
  ref,
  anchor,
  bold,
  italic,
  href,
  blockType,
  headingLevel,
  align,
  linkOpen,
  linkDraft,
  linkError,
  linkInputRef,
  onBold,
  onItalic,
  onHeading,
  onList,
  onAlign,
  onOpenLink,
  onLinkDraft,
  onApplyLink,
  onRemoveLink,
  onCloseLink,
}: {
  ref?: Ref<HTMLDivElement>;
  anchor: HTMLElement | null;
  bold: boolean;
  italic: boolean;
  href: string | null;
  blockType: TextBlock["type"];
  headingLevel: HeadingLevel | null;
  align: TextAlign;
  hasSelection: boolean;
  linkOpen: boolean;
  linkDraft: string;
  linkError: string | null;
  linkInputRef: React.RefObject<HTMLInputElement | null>;
  onBold: () => void;
  onItalic: () => void;
  onHeading: (level: HeadingLevel) => void;
  onList: () => void;
  onAlign: (align: TextAlign) => void;
  onOpenLink: () => void;
  onLinkDraft: (value: string) => void;
  onApplyLink: () => void;
  onRemoveLink: () => void;
  onCloseLink: () => void;
}) {
  const geometry = useAnchorGeometry(anchor);
  if (!geometry) return null;
  const { rect: r, viewportWidth, viewportHeight } = geometry;
  const barHeight = linkOpen ? 84 : 38;
  const placeAbove = r.top >= barHeight + 12;
  const left = Math.min(Math.max(8, r.left), Math.max(8, viewportWidth - 380));
  const style: CSSProperties = placeAbove
    ? { position: "fixed", left, bottom: viewportHeight - r.top + 6 }
    : { position: "fixed", left, top: r.bottom + 6 };

  return createPortal(
    <div
      ref={ref}
      role="toolbar"
      aria-label="Text formatting"
      data-no-shortcuts
      onMouseDown={(e) => e.stopPropagation()}
      style={style}
      className="z-50 flex flex-col gap-1.5 rounded-lg border border-zinc-200 bg-white p-1 text-zinc-800 shadow-[0_8px_24px_-6px_rgba(24,24,27,0.18),0_2px_6px_-2px_rgba(24,24,27,0.08)]"
    >
      <div className="flex items-center gap-0.5">
        <ToolbarButton label="Bold" active={bold} onClick={onBold}>
          <Icon name="bold" size={14} />
        </ToolbarButton>
        <ToolbarButton label="Italic" active={italic} onClick={onItalic}>
          <Icon name="italic" size={14} />
        </ToolbarButton>
        <ToolbarButton label="Link" active={Boolean(href) || linkOpen} onClick={onOpenLink}>
          <Icon name="link" size={14} />
        </ToolbarButton>
        <span className="mx-1 h-4 w-px bg-zinc-200" aria-hidden />
        {([1, 2, 3] as const).map((lvl) => (
          <ToolbarButton
            key={lvl}
            label={`Heading ${lvl}`}
            active={blockType === "heading" && headingLevel === lvl}
            onClick={() => onHeading(lvl)}
          >
            H{lvl}
          </ToolbarButton>
        ))}
        <ToolbarButton label="Bullet list" active={blockType === "listItem"} onClick={onList}>
          <Icon name="list" size={14} />
        </ToolbarButton>
        <span className="mx-1 h-4 w-px bg-zinc-200" aria-hidden />
        <ToolbarButton label="Align left" active={align === "left"} onClick={() => onAlign("left")}>
          <Icon name="alignLeft" size={14} />
        </ToolbarButton>
        <ToolbarButton label="Align center" active={align === "center"} onClick={() => onAlign("center")}>
          <Icon name="alignCenter" size={14} />
        </ToolbarButton>
        <ToolbarButton label="Align right" active={align === "right"} onClick={() => onAlign("right")}>
          <Icon name="alignRight" size={14} />
        </ToolbarButton>
      </div>
      {linkOpen && (
        <div className="flex flex-col gap-1 border-t border-zinc-100 px-1 pt-1.5 pb-0.5">
          <div className="flex items-center gap-1">
            <input
              ref={linkInputRef}
              type="text"
              aria-label="Link URL"
              placeholder="https://example.com or mailto:..."
              value={linkDraft}
              onChange={(e) => onLinkDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onApplyLink();
                } else if (e.key === "Escape" || (isShortcut(e.nativeEvent, "link") && !(APPLE && e.ctrlKey))) {
                  // ⌃K in a Mac text field deletes to the end of the line, so only ⌘K closes the link bar there.
                  e.preventDefault();
                  e.stopPropagation();
                  onCloseLink();
                }
              }}
              className="h-7 min-w-[200px] flex-1 rounded border border-zinc-200 px-2 text-xs text-zinc-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
            <button
              type="button"
              onClick={onApplyLink}
              className="h-7 rounded bg-primary px-2.5 text-xs font-medium text-white hover:bg-primary-hover active:bg-primary-pressed"
            >
              Apply
            </button>
            {href && (
              <button
                type="button"
                onClick={onRemoveLink}
                className="h-7 rounded border border-zinc-200 px-2 text-xs font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
              >
                Remove
              </button>
            )}
          </div>
          {linkError && (
            <p role="alert" className="text-[11px] text-red-600">
              {linkError}
            </p>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
