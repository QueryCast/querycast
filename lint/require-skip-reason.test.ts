import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/require-skip-reason", "fixture.test.ts");

describe("querycast/require-skip-reason", () => {
  rule.valid(
    "it.skip with quarantine comment above",
    'declare const it: { skip: (t: string, f: () => void) => void };\n// quarantine: #123 flaky on Linux\nit.skip("checks layout", () => {});\n',
  );
  rule.valid(
    "describe.todo with quarantine comment above",
    'declare const describe: { todo: (t: string) => void };\n// quarantine: #45 pending server support\ndescribe.todo("handles reconnect");\n',
  );
  rule.valid(
    "it.skipIf conditional skip",
    'declare const it: { skipIf: (c: boolean) => (t: string, f: () => void) => void };\nit.skipIf(!process.env.CI)("runs in CI", () => {});\n',
  );
  rule.valid(
    "describe.skipIf conditional skip",
    'declare const describe: { skipIf: (c: boolean) => (t: string, f: () => void) => void };\ndescribe.skipIf(!process.env.TEST_S3)("S3", () => {});\n',
  );
  rule.valid(
    "Playwright conditional test.skip with reason",
    'declare const test: { skip: (c: boolean, reason: string) => void };\ntest.skip(!process.env.QUERYCAST_PERF, "set QUERYCAST_PERF=1 to measure");\n',
  );
  rule.valid(
    "it.skip.each with quarantine comment above",
    'declare const it: { skip: { each: (t: unknown[]) => (n: string, f: () => void) => void } };\n// quarantine: #12 waits on the fixture rewrite\nit.skip.each([1, 2])("case %s", () => {});\n',
  );
  rule.valid(
    "ctx.skip with a condition",
    'declare const it: (t: string, f: (ctx: { skip: (c?: boolean) => void }) => void) => void;\nit("needs S3", (ctx) => { ctx.skip(!process.env.TEST_S3); });\n',
  );
  rule.valid(
    "skipIf with a real condition",
    'declare const it: { skipIf: (c: boolean) => (t: string, f: () => void) => void };\nit.skipIf(process.platform === "win32")("posix only", () => {});\n',
  );

  rule.invalid(
    "it.skip without quarantine comment",
    'declare const it: { skip: (t: string, f: () => void) => void };\nit.skip("checks layout", () => {});\n',
  );
  rule.invalid(
    "describe.skip without quarantine comment",
    'declare const describe: { skip: (t: string, f: () => void) => void };\ndescribe.skip("S3", () => {});\n',
  );
  rule.invalid(
    "it.todo without quarantine comment",
    'declare const it: { todo: (t: string) => void };\nit.todo("needs implementation");\n',
  );
  rule.invalid(
    "quarantine comment missing reason text",
    'declare const it: { skip: (t: string, f: () => void) => void };\n// quarantine: #123\nit.skip("checks layout", () => {});\n',
  );
  rule.invalid(
    "Playwright test.skip with condition but no reason string",
    "declare const test: { skip: (c: boolean) => void };\ntest.skip(!process.env.CI);\n",
  );
  rule.invalid(
    "Playwright unconditional test.skip(true, reason)",
    'declare const test: { skip: (c: boolean, r: string) => void };\ntest.skip(true, "broken");\n',
  );
  rule.invalid(
    "it.skip.each",
    'declare const it: { skip: { each: (t: unknown[]) => (n: string, f: () => void) => void } };\nit.skip.each([1, 2])("case %s", () => {});\n',
  );
  rule.invalid(
    "describe.skip.each",
    'declare const describe: { skip: { each: (t: unknown[]) => (n: string, f: () => void) => void } };\ndescribe.skip.each([1])("suite %s", () => {});\n',
  );
  rule.invalid(
    "test.skip.concurrent",
    'declare const test: { skip: { concurrent: (n: string, f: () => void) => void } };\ntest.skip.concurrent("parallel", () => {});\n',
  );
  rule.invalid(
    "skipIf(true)",
    'declare const it: { skipIf: (c: boolean) => (t: string, f: () => void) => void };\nit.skipIf(true)("never runs", () => {});\n',
  );
  rule.invalid(
    "ctx.skip() with no condition",
    'declare const it: (t: string, f: (ctx: { skip: () => void }) => void) => void;\nit("broken", (ctx) => { ctx.skip(); });\n',
  );
  rule.invalid(
    "context.skip(true)",
    'declare const it: (t: string, f: (context: { skip: (c: boolean) => void }) => void) => void;\nit("broken", (context) => { context.skip(true); });\n',
  );
});
