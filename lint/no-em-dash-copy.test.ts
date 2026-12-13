import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-em-dash-copy", "fixture.tsx");

describe("querycast/no-em-dash-copy", () => {
  rule.valid("copy with a colon", 'export const notice = "Preview only: switch to Desktop to edit";\n');
  rule.valid("the lone placeholder glyph", 'export const NONE = "\u2014";\n');
  rule.valid("an em dash in a comment", '// Start \u2014 end.\nexport const x = 1;\n');
  rule.valid("the placeholder alone in JSX", "export const el = <td>\n  \u2014\n</td>;\n");

  rule.invalid("a spaced em dash literal", 'export const sep = " \u2014 ";\n');
  rule.invalid("JSX text between expressions", "declare const a: string, b: string;\nexport const el = <span>{a} \u2014 {b}</span>;\n");

  rule.invalid("a string literal", 'export const notice = "Preview only \u2014 switch to Desktop";\n');
  rule.invalid("a template literal", "declare const label: string;\nexport const title = `${label} \u2014 would overlap`;\n");
  rule.invalid("JSX text", "export const el = <span>No filters \u2014 click a chart</span>;\n");
  rule.invalid("a JSX attribute", 'export const el = <span title="Hidden \u2014 double-click to rename" />;\n');
});
