import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-low-value-comments");

describe("querycast/no-low-value-comments", () => {
  rule.valid("a constraint the code can't show", "// BigQuery rejects queries over 1 MB of SQL.\nexport const limit = 1;\n");
  rule.valid("a licence header", "/*\n * Copyright (c) 2026 Someone\n * a\n * b\n * c\n */\nexport const x = 1;\n");
  rule.valid("a quarantine marker", "// quarantine: #123 flaky on CI\nexport const x = 1;\n");
  rule.valid("a lint directive", "// eslint-disable-next-line no-control-regex -- matching control characters\nexport const x = /\\u0000/;\n");
  rule.valid("an external tracker reference", "// Works around vitejs/vite#1234 in dev builds.\nexport const x = 1;\n");

  rule.invalid("an issue number", "// Fixes the crash from #42 on empty sheets.\nexport const x = 1;\n");
  rule.invalid("a planning doc reference", "// Required by TIER2 for the hosted launch.\nexport const x = 1;\n");
  rule.invalid("an ADR reference", "// See ADR 0002 for why.\nexport const x = 1;\n");
  rule.invalid("a section divider", "// ---------- helpers ----------\nexport const x = 1;\n");
  rule.invalid("commented-out code", "// const old = compute();\nexport const x = 1;\n");
  rule.invalid("a comment that repeats the name below", "// The row count.\nexport const rowCount = 1;\n");
  rule.invalid("a TODO with no issue", "// TODO handle empty sheets\nexport const x = 1;\n");
  rule.invalid("a comment over four lines", "// one\n// two\n// three\n// four\n// five\nexport const x = 1;\n");
});
