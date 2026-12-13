import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/require-raw-sql-reason");

const decl = "declare const sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown;\n";

describe("querycast/require-raw-sql-reason", () => {
  rule.valid("a reason on the line above", `${decl}// Bumps in SQL so two concurrent writers never read the same revision.\nexport const next = sql\`revision + 1\`;\n`);
  rule.valid("an untagged template", "export const name = `revision + 1`;\n");

  rule.invalid("no comment", `${decl}export const next = sql\`revision + 1\`;\n`);
  rule.invalid("a comment two lines above", `${decl}// Bumps the revision.\n\nexport const next = sql\`revision + 1\`;\n`);
});
