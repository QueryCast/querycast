import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-browser-dialogs", "fixture.tsx");

describe("querycast/no-browser-dialogs", () => {
  rule.valid("a method named confirm on another object", 'declare const dialog: { confirm: (m: string) => void };\ndialog.confirm("ok");\n');
  rule.valid("a local function named prompt", 'function prompt(text: string) { return text; }\nprompt("x");\n');

  rule.invalid("window.confirm", 'export const ok = window.confirm("Remove it?");\n');
  rule.invalid("bare alert", 'alert("Saved");\n');
  rule.invalid("globalThis.prompt", 'export const name = globalThis.prompt("Name?");\n');
});
