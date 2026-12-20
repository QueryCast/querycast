import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-plan-refs-in-test-titles", "fixture.test.ts");

describe("querycast/no-plan-refs-in-test-titles", () => {
  rule.valid("a title that says what it checks", 'declare const it: (t: string, f: () => void) => void;\nit("rounds to two decimals", () => {});\n');
  rule.valid("an external tracker reference", 'declare const it: (t: string, f: () => void) => void;\nit("works around vitejs/vite#1234", () => {});\n');

  rule.invalid("a tier reference", 'declare const describe: (t: string, f: () => void) => void;\ndescribe("Tier 5 chart types", () => {});\n');
  rule.invalid("an issue number", 'declare const it: (t: string, f: () => void) => void;\nit("parameters (#16)", () => {});\n');
  rule.invalid("a modifier call", 'declare const it: { skip: (t: string, f: () => void) => void };\nit.skip("see ADR 0002", () => {});\n');
  rule.invalid("a review-round reference", 'declare const it: (t: string, f: () => void) => void;\nit("clears failure (review round 1, bug 2)", () => {});\n');
  rule.invalid("a phase label", 'declare const it: (t: string, f: () => void) => void;\nit("phase D: scatter slots", () => {});\n');
});
