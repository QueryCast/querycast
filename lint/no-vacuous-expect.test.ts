import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-vacuous-expect", "fixture.test.ts");

const decl =
  "declare const expect: (v: unknown) => { toBeDefined: () => void; not: { toBeUndefined: () => void } };\n" +
  "declare const res: { totals?: unknown } | null;\n";

describe("querycast/no-vacuous-expect", () => {
  rule.valid("expect(res?.totals).toBeDefined()", `${decl}expect(res?.totals).toBeDefined();\n`);

  rule.invalid("boolean && passed to toBeDefined()", `${decl}expect(res !== null && "totals" in res && res.totals).toBeDefined();\n`);
  rule.invalid("object && passed to toBeDefined()", `${decl}expect(res && res.totals).toBeDefined();\n`);
  rule.invalid("boolean && passed to not.toBeUndefined()", `${decl}expect(res !== null && res.totals).not.toBeUndefined();\n`);
});
