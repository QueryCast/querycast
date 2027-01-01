import { normalizeRuns } from "./richText";
import type { HeadingLevel, TextBlock, TextRun } from "./types";

const MARK = /(\*\*\*|___)(?=\S)(.+?)(?<=\S)\1|(\*\*|__)(?=\S)(.+?)(?<=\S)\3|(?<![\w*])(\*|_)(?=\S)(.+?)(?<=\S)\5(?![\w*])/;

function runsOf(text: string, marks: Omit<TextRun, "text"> = {}): TextRun[] {
  const match = MARK.exec(text);
  if (!match) return text ? [{ text, ...marks }] : [];
  const [whole, both, bothText, bold, boldText, , italicText] = match;
  const inner = both ? { bold: true, italic: true } : bold ? { bold: true } : { italic: true };
  return [
    ...runsOf(text.slice(0, match.index), marks),
    ...runsOf((bothText ?? boldText ?? italicText)!, { ...marks, ...inner }),
    ...runsOf(text.slice(match.index + whole.length), marks),
  ];
}

/** Headings, paragraphs, bullets, bold and italic: what a text widget can hold. A link keeps only its words. */
export function blocksFromMarkdown(markdown: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim().replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
    if (line === "") continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^(?:[-*+•]|\d+[.)])\s+(.*)$/.exec(line);
    const runs = normalizeRuns(runsOf(heading?.[2] ?? item?.[1] ?? line));
    if (heading) blocks.push({ type: "heading", level: Math.min(heading[1]!.length, 3) as HeadingLevel, runs });
    else blocks.push({ type: item ? "listItem" : "paragraph", runs });
  }
  return blocks.length > 0 ? blocks : [{ type: "paragraph", runs: [] }];
}

/** The words of a text widget as `blocksFromMarkdown` reads them back. Links and alignment have no form here. */
export function markdownFromBlocks(blocks: readonly TextBlock[]): string {
  const marked = ({ text, bold, italic }: TextRun) => {
    const mark = `${bold ? "**" : ""}${italic ? "*" : ""}`;
    const [, before, words, after] = /^(\s*)(.*?)(\s*)$/s.exec(text)!;
    return mark && words ? `${before}${mark}${words}${[...mark].reverse().join("")}${after}` : text;
  };
  return blocks
    .map((block) => {
      const words = block.runs.map(marked).join("");
      return block.type === "heading" ? `${"#".repeat(block.level)} ${words}` : block.type === "listItem" ? `- ${words}` : words;
    })
    .join("\n");
}
