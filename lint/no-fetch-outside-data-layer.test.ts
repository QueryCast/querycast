import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-fetch-outside-data-layer", "fixture.tsx");

describe("querycast/no-fetch-outside-data-layer", () => {
  rule.valid("calling an action module", 'declare const loadReport: (id: string) => Promise<void>;\nvoid loadReport("r1");\n');
  rule.valid("a method named fetch on another object", 'declare const client: { fetch: (u: string) => void };\nclient.fetch("/x");\n');

  rule.invalid("global fetch", 'void fetch("/api/reports");\n');
  rule.invalid("window.fetch", 'void window.fetch("/api/reports");\n');
  rule.invalid("globalThis.fetch passed as a reference", "export const f = globalThis.fetch;\n");
});
