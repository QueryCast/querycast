import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-vacuous-expect", "fixture.test.ts");

const decl =
  "declare const expect: (v: unknown) => { toBeDefined: () => void; toHaveBeenCalledTimes: (n: number) => void; not: { toBeUndefined: () => void; toHaveBeenCalled: () => void } };\n" +
  "declare const it: (t: string, f: () => void) => void;\n" +
  "declare const renderToStaticMarkup: (el: unknown) => string;\n" +
  "declare const res: { totals?: unknown };\n" +
  "declare const spy: () => void;\n";

describe("querycast/no-vacuous-expect", () => {
  rule.valid("expect(res.totals).toBeDefined()", `${decl}expect(res.totals).toBeDefined();\n`);
  rule.valid("renderToStaticMarkup asserting HTML only", `${decl}it("escapes html", () => { const html = renderToStaticMarkup({}); expect(html).toBeDefined(); });\n`);

  rule.invalid("boolean && passed to toBeDefined()", `${decl}expect("totals" in res && res.totals).toBeDefined();\n`);
  rule.invalid("boolean && passed to not.toBeUndefined()", `${decl}expect(res !== null && res.totals).not.toBeUndefined();\n`);
  rule.invalid("renderToStaticMarkup paired with not.toHaveBeenCalled()", `${decl}it("does not query", () => { renderToStaticMarkup({}); expect(spy).not.toHaveBeenCalled(); });\n`);
});
