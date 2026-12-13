import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-source-kind-check");

describe("querycast/no-source-kind-check", () => {
  rule.valid("isLiveSource()", "declare const isLiveSource: (d: unknown) => boolean;\ndeclare const ds: unknown;\nexport const live = isLiveSource(ds);\n");
  rule.valid("a local source kind", 'declare const ds: { kind: string };\nexport const csv = ds.kind === "csv";\n');

  rule.invalid("a member comparison", 'declare const ds: { kind: string };\nexport const bq = ds.kind === "bigquery";\n');
  rule.invalid("a reversed comparison", 'declare const kind: string;\nexport const notBq = "bigquery" !== kind;\n');
  rule.invalid(
    "a switch case",
    'declare const ds: { kind: string };\nexport function f() {\n  switch (ds.kind) {\n    case "bigquery":\n      return 1;\n  }\n  return 0;\n}\n',
  );
});
