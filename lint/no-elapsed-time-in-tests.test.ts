import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-elapsed-time-in-tests", "fixture.test.ts");

const decl = "declare const expect: (v: unknown) => { toBeLessThan: (n: number) => void; toBeGreaterThan: (n: number) => void };\n";

describe("querycast/no-elapsed-time-in-tests", () => {
  rule.valid("Date.now() for a fixture timestamp", "const yesterday = Date.now() - 86_400_000;\nvoid yesterday;\n");
  rule.valid("Date.now() subtraction logged without asserting on it", "const start = Date.now();\nconst delta = Date.now() - start;\nvoid delta;\n");

  rule.invalid("performance.now() in a test", `${decl}const t0 = performance.now();\nexpect(performance.now() - t0).toBeLessThan(400);\n`);
  rule.invalid("inline Date.now() elapsed time in expect", `${decl}const started = Date.now();\nexpect(Date.now() - started).toBeLessThan(1000);\n`);
  rule.invalid("variable holding Date.now() elapsed time passed to expect", `${decl}const started = Date.now();\nconst elapsed = Date.now() - started;\nexpect(elapsed).toBeLessThan(1000);\n`);
});
