import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-raw-resize-observer", "fixture.tsx");

describe("querycast/no-raw-resize-observer", () => {
  rule.valid("the shared hook", "declare const useBoxWidth: () => [unknown, number];\nexport const [ref, width] = useBoxWidth();\n");

  rule.invalid("new ResizeObserver", "export const ro = new ResizeObserver(() => {});\n");
  rule.invalid("new window.ResizeObserver", "export const ro = new window.ResizeObserver(() => {});\n");
});
