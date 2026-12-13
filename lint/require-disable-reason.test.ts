import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/require-disable-reason");

describe("querycast/require-disable-reason", () => {
  rule.valid("a suppression with a reason", "// eslint-disable-next-line no-control-regex -- matching control characters\nexport const x = /\\u0000/;\n");
  rule.valid("an oxlint suppression with a reason", "// oxlint-disable-next-line no-control-regex -- matching control characters\nexport const x = /\\u0000/;\n");

  rule.invalid("an eslint suppression with no reason", "// eslint-disable-next-line no-control-regex\nexport const x = /\\u0000/;\n");
  rule.invalid("an oxlint suppression with no reason", "// oxlint-disable-next-line no-control-regex\nexport const x = /\\u0000/;\n");});
