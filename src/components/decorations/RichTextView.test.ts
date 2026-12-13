import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { themeById } from "../../document/themes";
import type { TextContent } from "../../document/types";
import { RichTextView } from "./RichTextView";

const clean = themeById("clean");
const midnight = themeById("midnight");

describe("RichTextView", () => {
  it("renders headings, paragraphs, grouped bullet lists, bold, italic, alignment, and safe links with React elements", () => {
    const content: TextContent = {
      blocks: [
        { type: "heading", level: 1, align: "center", runs: [{ text: "Executive Summary" }] },
        {
          type: "paragraph",
          align: "right",
          runs: [
            { text: "Revenue is " },
            { text: "up 18%", bold: true, italic: true },
            { text: " — see " },
            { text: "source", href: "https://example.com/q4" },
            { text: " or " },
            { text: "email", href: "mailto:team@example.com" },
          ],
        },
        { type: "listItem", runs: [{ text: "EMEA" }] },
        { type: "listItem", runs: [{ text: "APAC", bold: true }] },
      ],
    };

    const html = renderToStaticMarkup(createElement(RichTextView, { content, theme: clean }));
    expect(html).toContain("<h1");
    expect(html).toContain("text-align:center");
    expect(html).toContain("Executive Summary");
    expect(html).toContain("text-align:right");
    expect(html).toContain("<strong><em>up 18%</em></strong>");
    expect(html).toContain('href="https://example.com/q4"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="mailto:team@example.com"');
    expect(html.match(/<ul\b/g)).toHaveLength(1);
    expect(html.match(/<li\b/g)).toHaveLength(2);
    expect(html).toContain("<strong>APAC</strong>");
  });

  it("escapes script tags and refuses to render unsafe link schemes even if passed directly", () => {
    const content: TextContent = {
      blocks: [
        {
          type: "paragraph",
          runs: [
            { text: '<script>alert("xss")</script><img src=x onerror=alert(1)>' },
            { text: "click me", href: "javascript:alert(1)" },
            { text: "data link", href: "data:text/html,<script>alert(1)</script>" },
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(RichTextView, { content, theme: clean }));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).toContain("click me");
    expect(html).toContain("data link");
  });

  it("uses the theme font and colours by default and recolours when switching themes", () => {
    const content: TextContent = {
      blocks: [{ type: "paragraph", runs: [{ text: "Hello " }, { text: "link", href: "https://example.com" }] }],
    };
    const lightHtml = renderToStaticMarkup(createElement(RichTextView, { content, theme: clean }));
    const darkHtml = renderToStaticMarkup(createElement(RichTextView, { content, theme: midnight }));

    expect(lightHtml).toContain(`color:${clean.text}`);
    expect(lightHtml).toContain(`color:${clean.accent}`);
    expect(darkHtml).toContain(`color:${midnight.text}`);
    expect(darkHtml).toContain(`color:${midnight.accent}`);
    expect(darkHtml).toContain("font-family:");
  });
});
