import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-polling-loop-in-tests", "fixture.test.ts");

const decl = "declare const ready: () => Promise<boolean>;\ndeclare const step: (i: unknown) => Promise<void>;\ndeclare const items: number[];\n";

describe("querycast/no-polling-loop-in-tests", () => {
  rule.valid("for...of awaiting each item", `${decl}for (const item of items) await step(item);\n`);
  rule.valid("a bounded for loop driving n steps", `${decl}for (let i = 0; i < 10; i++) await step(i);\n`);
  rule.valid("a while loop without await", "const rows = [[1], []];\nwhile (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();\n");
  rule.valid("await inside a callback in the loop", `${decl}let n = 0;\nwhile (n < 3) { items.forEach(async (i) => { await step(i); }); n++; }\n`);

  rule.invalid("while awaiting a check", `${decl}while (!(await ready())) await step(0);\n`);
  rule.invalid("do...while awaiting", `${decl}do { await step(0); } while (items.length === 0);\n`);
  rule.invalid("an unbounded for loop", `${decl}for (;;) { if (await ready()) break; }\n`);
  rule.invalid("a retry loop that exits early", `${decl}for (let i = 0; i < 50; i++) { if (await ready()) break; await step(i); }\n`);
  rule.invalid("a microtask spin loop", "for (let i = 0; i < 8; i++) await Promise.resolve();\n");
});
