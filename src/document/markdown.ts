import { normalizeRuns } from "./richText";
import type { HeadingLevel, TextBlock, TextRun } from "./types";

const MARK = /(\*\*\*|___)(?=\S)(.+?)(?<=\S)\1|(\*\*|__)(?=\S)(.+?)(?<=\S)\3|(?<!\*)(\*)(?=\S)(.+?)(?:(?<=[^\s*])\*(?!\*(?!\*\S))|(?<=\S\*\*)\*(?!\*))|(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/;

/** What a backslash keeps as itself. Such a character sits out the parsing as one nobody types. */
const PLAIN = "\\*_#+•.)[-";
const hidden = (line: string) => line.replace(/\\([\\*_#+•.)[-])/g, (_, char: string) => String.fromCharCode(0xe000 + PLAIN.indexOf(char)));
const shown = (text: string) => text.replace(/[\ue000-\ue009]/g, (char) => PLAIN[char.charCodeAt(0) - 0xe000]!);

function runsOf(text: string, marks: Omit<TextRun, "text"> = {}): TextRun[] {
  const match = MARK.exec(text);
  if (!match) return text ? [{ text, ...marks }] : [];
  const [whole, both, bothText, bold, boldText, , starText, lineText] = match;
  const inner = both ? { bold: true, italic: true } : bold ? { bold: true } : { italic: true };
  return [
    ...runsOf(text.slice(0, match.index), marks),
    ...runsOf((bothText ?? boldText ?? starText ?? lineText)!, { ...marks, ...inner }),
    ...runsOf(text.slice(match.index + whole.length), marks),
  ];
}

/** Headings, paragraphs, bullets, bold and italic: what a text widget can hold. A link keeps only its words. */
export function blocksFromMarkdown(markdown: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  for (const raw of markdown.split(/\r?\n/)) {
    const line = hidden(raw.trim()).replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
    if (line === "") continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^(?:[-*+•]|\d+[.)])\s+(.*)$/.exec(line);
    const runs = normalizeRuns(runsOf(heading?.[2] ?? item?.[1] ?? line)).map((run) => ({ ...run, text: shown(run.text) }));
    if (heading) blocks.push({ type: "heading", level: Math.min(heading[1]!.length, 3) as HeadingLevel, runs });
    else blocks.push({ type: item ? "listItem" : "paragraph", runs });
  }
  return blocks.length > 0 ? blocks : [{ type: "paragraph", runs: [] }];
}

const escaped = (text: string, linky: boolean) =>
  text.replace(/\\(?=[\\*_#+•.)[-]|$)|\*|(?<!\w)_|_(?!\w)|__+|\[/g, (found) => (found === "[" && !linky ? found : found.replace(/./g, "\\$&")));
const startsPlain = (line: string) => line.replace(/^(\d*)([#+•.)-])(?=#*\s)/, "$1\\$2");

/** The words of a text widget as `blocksFromMarkdown` reads them back. Links and alignment have no form here. */
export function markdownFromBlocks(blocks: readonly TextBlock[]): string {
  const marked = ({ text, bold, italic }: TextRun, linky: boolean) => {
    const mark = `${bold ? "**" : ""}${italic ? "*" : ""}`;
    const [, before, words, after] = /^(\s*)(.*?)(\s*)$/s.exec(text)!;
    return mark && words ? `${before}${mark}${escaped(words, linky)}${mark}${after}` : escaped(text, linky);
  };
  return blocks
    .map((block) => {
      const linky = block.runs.map(({ text }) => text).join("").includes("](");
      const words = block.runs.map((run) => marked(run, linky)).join("");
      return block.type === "heading" ? `${"#".repeat(block.level)} ${words}` : block.type === "listItem" ? `- ${words}` : startsPlain(words);
    })
    .join("\n");
}
