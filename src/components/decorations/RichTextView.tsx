import type { CSSProperties, ReactNode, Ref } from "react";
import { resolveColor } from "../../document/colors";
import { isSafeHref } from "../../document/richText";
import type { HeadingLevel, TextBlock, TextContent, TextRun, Theme } from "../../document/types";

const HEADING_CLASS: Record<HeadingLevel, string> = {
  1: "text-[22px] font-bold leading-tight tracking-tight",
  2: "text-[17px] font-semibold leading-snug tracking-tight",
  3: "text-[14px] font-semibold leading-snug",
};

function renderRun(run: TextRun, key: number, linkColor: string, interactiveLinks: boolean): ReactNode {
  let node: ReactNode = run.text;
  if (run.italic) node = <em>{node}</em>;
  if (run.bold) node = <strong>{node}</strong>;
  if (run.href && isSafeHref(run.href)) {
    const external = run.href.startsWith("http:") || run.href.startsWith("https:");
    return (
      <a
        key={key}
        href={run.href}
        target={external ? "_blank" : undefined}
        rel="noopener noreferrer"
        className="underline decoration-current/60 underline-offset-2 hover:decoration-current"
        style={{ color: linkColor }}
        onClick={interactiveLinks ? undefined : (e) => e.preventDefault()}
      >
        {node}
      </a>
    );
  }
  return <span key={key}>{node}</span>;
}

function renderRuns(runs: readonly TextRun[], linkColor: string, interactiveLinks: boolean): ReactNode {
  if (runs.length === 0) return <br />;
  return runs.map((run, i) => renderRun(run, i, linkColor, interactiveLinks));
}

function blockStyle(block: TextBlock): CSSProperties | undefined {
  return block.align && block.align !== "left" ? { textAlign: block.align } : undefined;
}

// No HTML injection, and safe link schemes only.
export function RichTextBlocks({
  blocks,
  theme,
  interactiveLinks = true,
}: {
  blocks: readonly TextBlock[];
  theme: Theme;
  interactiveLinks?: boolean;
}) {
  const linkColor = resolveColor("accent", theme);
  const out: ReactNode[] = [];

  for (let i = 0; i < blocks.length; ) {
    const block = blocks[i]!;
    if (block.type === "listItem") {
      const items: ReactNode[] = [];
      const start = i;
      while (i < blocks.length && blocks[i]!.type === "listItem") {
        const li = blocks[i]!;
        items.push(
          <li key={i} data-block-index={i} style={blockStyle(li)}>
            {renderRuns(li.runs, linkColor, interactiveLinks)}
          </li>,
        );
        i++;
      }
      out.push(
        <ul key={`ul-${start}`} className="list-disc space-y-0.5 pl-5 text-[13px] leading-relaxed">
          {items}
        </ul>,
      );
      continue;
    }

    const content = renderRuns(block.runs, linkColor, interactiveLinks);
    const style = blockStyle(block);
    if (block.type === "heading") {
      const cls = HEADING_CLASS[block.level];
      if (block.level === 1) {
        out.push(
          <h1 key={i} data-block-index={i} className={cls} style={style}>
            {content}
          </h1>,
        );
      } else if (block.level === 2) {
        out.push(
          <h2 key={i} data-block-index={i} className={cls} style={style}>
            {content}
          </h2>,
        );
      } else {
        out.push(
          <h3 key={i} data-block-index={i} className={cls} style={style}>
            {content}
          </h3>,
        );
      }
    } else {
      out.push(
        <p key={i} data-block-index={i} className="text-[13px] leading-relaxed" style={style}>
          {content}
        </p>,
      );
    }
    i++;
  }

  return <>{out}</>;
}

export function isRichTextEmpty(content: TextContent): boolean {
  return content.blocks.length === 1 && content.blocks[0]!.type === "paragraph" && content.blocks[0]!.runs.length === 0;
}

export function RichTextView({
  content,
  theme,
  placeholder,
  interactiveLinks = true,
  className = "",
  contentRef,
}: {
  content: TextContent;
  theme: Theme;
  placeholder?: string;
  interactiveLinks?: boolean;
  className?: string;
  contentRef?: Ref<HTMLDivElement>;
}) {
  const empty = isRichTextEmpty(content);
  return (
    <div
      data-text-view
      className={`h-full w-full overflow-auto break-words ${className}`}
      style={{
        fontFamily: theme.fontFamily,
        color: resolveColor(content.color ?? "text", theme),
        background: resolveColor(content.background ?? "transparent", theme),
        borderRadius: content.background && content.background !== "transparent" ? theme.radius : undefined,
      }}
    >
      <div ref={contentRef}>
        <div className="space-y-1 px-3 py-2">
          {empty && placeholder ? (
            <p className="text-[13px] leading-relaxed" style={{ color: theme.mutedText }}>
              {placeholder}
            </p>
          ) : (
            <RichTextBlocks blocks={content.blocks} theme={theme} interactiveLinks={interactiveLinks} />
          )}
        </div>
      </div>
    </div>
  );
}
